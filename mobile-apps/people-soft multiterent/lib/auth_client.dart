import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http_base;
export 'package:http/http.dart' show MultipartRequest, MultipartFile, Response, StreamedResponse, ByteStream;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:hrmappfrontend/port.dart';

// ── In-memory HTTP Response Cache ─────────────────────────────────────────
// Caches GET responses by URL for a configurable TTL.
// Dramatically reduces redundant API calls when navigating between screens.
class _CacheEntry {
  final http_base.Response response;
  final DateTime expiresAt;
  _CacheEntry(this.response, Duration ttl)
      : expiresAt = DateTime.now().add(ttl);
  bool get isValid => DateTime.now().isBefore(expiresAt);
}

final Map<String, _CacheEntry> _responseCache = {};

const Duration _defaultCacheTtl = Duration(minutes: 3);

/// Returns a cached response if valid, otherwise null.
http_base.Response? getCachedResponse(String url) {
  final entry = _responseCache[url];
  if (entry != null && entry.isValid) return entry.response;
  _responseCache.remove(url); // expired
  return null;
}

/// Stores a response in the cache.
void cacheResponse(String url, http_base.Response response,
    {Duration ttl = _defaultCacheTtl}) {
  if (response.statusCode >= 200 && response.statusCode < 300) {
    _responseCache[url] = _CacheEntry(response, ttl);
  }
}

/// Invalidates the cache for a specific URL (call after mutations).
void invalidateCache(String url) => _responseCache.remove(url);

/// Clears the entire cache (e.g. on logout).
void clearCache() => _responseCache.clear();
// ──────────────────────────────────────────────────────────────────────────

const Set<String> _authPathsWithoutRefresh = {
  '/api/auth/login',
  '/api/auth/unified-login',
  '/api/auth/refresh',
  '/api/auth/mfa/verify-login',
  '/api/auth/logout',
};

bool _shouldSkipRefresh(String path) {
  for (final authPath in _authPathsWithoutRefresh) {
    if (path.endsWith(authPath)) return true;
  }
  return false;
}

/// Returns true if [token] is a JWT whose `exp` claim is expired or within [buffer].
bool _isJwtExpiringSoon(String token, {Duration buffer = const Duration(seconds: 30)}) {
  try {
    final parts = token.split('.');
    if (parts.length != 3) return false;
    final payloadJson = utf8.decode(base64Url.decode(base64Url.normalize(parts[1])));
    final payload = jsonDecode(payloadJson);
    if (payload is! Map<String, dynamic>) return false;
    final exp = payload['exp'];
    if (exp is! num) return false;
    final expiry = DateTime.fromMillisecondsSinceEpoch(exp.toInt() * 1000);
    return DateTime.now().isAfter(expiry.subtract(buffer));
  } catch (_) {
    return false;
  }
}

class AuthClient extends http_base.BaseClient {
  final http_base.Client _inner;
  Future<String?>? _refreshInFlight;

  AuthClient([http_base.Client? innerClient]) : _inner = innerClient ?? http_base.Client();

  Future<String?> refreshAccessToken() {
    final existing = _refreshInFlight;
    if (existing != null) return existing;

    final future = _performTokenRefresh().whenComplete(() {
      _refreshInFlight = null;
    });
    _refreshInFlight = future;
    return future;
  }

  Future<String?> _performTokenRefresh() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final refreshToken = prefs.getString('refresh_token');
      if (refreshToken == null || refreshToken.isEmpty) {
        return null;
      }

      final res = await _inner.post(
        Uri.parse('${getBaseUrl()}/api/auth/refresh'),
        headers: {'Content-Type': 'application/json'},
        body: jsonEncode({'refreshToken': refreshToken}),
      );

      if (res.statusCode == 200) {
        final data = jsonDecode(res.body);
        if (data is Map<String, dynamic>) {
          final newToken = (data['token'] ?? data['auth_token'] ?? '') as String;
          final newRefreshToken = (data['refreshToken'] ?? '') as String;

          if (newToken.isNotEmpty) {
            await prefs.setString('auth_token', newToken);
            if (prefs.containsKey('hr_auth_token') || prefs.getBool('hr_logged_in') == true) {
              await prefs.setString('hr_auth_token', newToken);
            }
            if (newRefreshToken.isNotEmpty) {
              await prefs.setString('refresh_token', newRefreshToken);
            }
            return newToken;
          }
        }
      }
    } catch (e) {
      debugPrint('Token refresh failed: $e');
    }
    return null;
  }

  Future<String?> getValidToken({bool forceRefresh = false}) async {
    final prefs = await SharedPreferences.getInstance();
    String? token = prefs.getString('auth_token');
    final hrToken = prefs.getString('hr_auth_token');
    if ((token == null || token.isEmpty) && hrToken != null && hrToken.isNotEmpty) {
      token = hrToken;
    }

    if (forceRefresh || (token != null && token.isNotEmpty && _isJwtExpiringSoon(token))) {
      final refreshed = await refreshAccessToken();
      if (refreshed != null && refreshed.isNotEmpty) {
        return refreshed;
      }
    }

    return token;
  }

  Future<void> revokeSessionOnServer() async {
    clearCache();
    try {
      final prefs = await SharedPreferences.getInstance();
      final refreshToken = prefs.getString('refresh_token');
      if (refreshToken != null && refreshToken.isNotEmpty) {
        await _inner.post(
          Uri.parse('${getBaseUrl()}/api/auth/logout'),
          headers: {'Content-Type': 'application/json'},
          body: jsonEncode({'refreshToken': refreshToken}),
        );
      }
      await prefs.remove('auth_token');
      await prefs.remove('hr_auth_token');
      await prefs.remove('refresh_token');
    } catch (e) {
      debugPrint('Server logout revocation failed: $e');
    }
  }

  @override
  Future<http_base.StreamedResponse> send(http_base.BaseRequest request) async {
    final skipRefresh = _shouldSkipRefresh(request.url.path);

    if (!skipRefresh) {
      final token = await getValidToken();
      if (token != null && token.isNotEmpty) {
        request.headers['Authorization'] = 'Bearer $token';
      }
    }

    // Snapshot Request fields before finalize() so we can retry once on 401
    String? retryMethod;
    Uri? retryUrl;
    Map<String, String>? retryHeaders;
    List<int>? retryBodyBytes;
    if (!skipRefresh && request is http_base.Request) {
      retryMethod = request.method;
      retryUrl = request.url;
      retryHeaders = Map<String, String>.from(request.headers);
      retryBodyBytes = request.bodyBytes;
    }

    final response = await _inner.send(request);

    if (response.statusCode == 401 && !skipRefresh && retryMethod != null && retryUrl != null) {
      final responseBytes = await response.stream.toBytes();
      final newToken = await refreshAccessToken();
      if (newToken != null && newToken.isNotEmpty) {
        final retryRequest = http_base.Request(retryMethod, retryUrl)
          ..headers.addAll(retryHeaders ?? {})
          ..headers['Authorization'] = 'Bearer $newToken'
          ..bodyBytes = retryBodyBytes ?? const [];
        return _inner.send(retryRequest);
      }

      return http_base.StreamedResponse(
        Stream.value(responseBytes),
        response.statusCode,
        contentLength: responseBytes.length,
        request: response.request,
        headers: response.headers,
        isRedirect: response.isRedirect,
        persistentConnection: response.persistentConnection,
        reasonPhrase: response.reasonPhrase,
      );
    }

    return response;
  }
}

final _client = AuthClient();

/// Returns a valid (auto-refreshed if expired) JWT access token for external clients (e.g. Dio).
Future<String?> getValidAuthToken({bool forceRefresh = false}) =>
    _client.getValidToken(forceRefresh: forceRefresh);

/// Revokes the current refresh token on the server and clears local token cache.
Future<void> revokeAuthSession() => _client.revokeSessionOnServer();

// ── Cached GET helper ──────────────────────────────────────────────────────
/// GET with optional caching. Pass [cacheTtl] to override the default 3-min TTL,
/// or [bypassCache] = true to always hit the network.
Future<http_base.Response> get(
  Uri url, {
  Map<String, String>? headers,
  Duration? cacheTtl,
  bool bypassCache = false,
}) async {
  final cacheKey = url.toString();
  if (!bypassCache) {
    final cached = getCachedResponse(cacheKey);
    if (cached != null) return cached;
  }
  final response = await _client.get(url, headers: headers);
  cacheResponse(cacheKey, response, ttl: cacheTtl ?? _defaultCacheTtl);
  return response;
}
// ──────────────────────────────────────────────────────────────────────────

Future<http_base.Response> post(Uri url, {Map<String, String>? headers, Object? body, Encoding? encoding}) => _client.post(url, headers: headers, body: body, encoding: encoding);
Future<http_base.Response> put(Uri url, {Map<String, String>? headers, Object? body, Encoding? encoding}) => _client.put(url, headers: headers, body: body, encoding: encoding);
Future<http_base.Response> delete(Uri url, {Map<String, String>? headers, Object? body, Encoding? encoding}) => _client.delete(url, headers: headers, body: body, encoding: encoding);
Future<http_base.Response> patch(Uri url, {Map<String, String>? headers, Object? body, Encoding? encoding}) => _client.patch(url, headers: headers, body: body, encoding: encoding);
Future<http_base.StreamedResponse> send(http_base.BaseRequest request) => _client.send(request);
