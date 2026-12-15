import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http_base;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:hrmappfrontend/auth_client.dart';

String _makeJwt({required int expSeconds}) {
  final header = base64Url.encode(utf8.encode('{"alg":"HS256","typ":"JWT"}')).replaceAll('=', '');
  final payload = base64Url
      .encode(utf8.encode(jsonEncode({'sub': 'u1', 'exp': expSeconds})))
      .replaceAll('=', '');
  return '$header.$payload.sig';
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('proactively refreshes expired JWT before sending API request without logout', () async {
    final expiredJwt = _makeJwt(
      expSeconds: DateTime.now().subtract(const Duration(minutes: 5)).millisecondsSinceEpoch ~/ 1000,
    );
    final freshJwt = _makeJwt(
      expSeconds: DateTime.now().add(const Duration(hours: 1)).millisecondsSinceEpoch ~/ 1000,
    );

    SharedPreferences.setMockInitialValues({
      'auth_token': expiredJwt,
      'refresh_token': 'refresh-1',
    });

    int refreshCalls = 0;
    String? seenAuthHeader;

    final mockInner = MockClient((request) async {
      if (request.url.path.endsWith('/api/auth/refresh')) {
        refreshCalls++;
        return http_base.Response(
          jsonEncode({
            'success': true,
            'token': freshJwt,
            'refreshToken': 'refresh-2',
          }),
          200,
        );
      }
      seenAuthHeader = request.headers['Authorization'];
      return http_base.Response('{"ok":true}', 200);
    });

    final client = AuthClient(mockInner);
    final res = await client.get(Uri.parse('http://localhost:5001/api/employee/profile'));

    expect(res.statusCode, 200);
    expect(refreshCalls, 1);
    expect(seenAuthHeader, 'Bearer $freshJwt');

    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('auth_token'), freshJwt);
    expect(prefs.getString('refresh_token'), 'refresh-2');
  });

  test('retries once on 401 with single-flight refresh across concurrent requests', () async {
    final validLookingJwt = _makeJwt(
      expSeconds: DateTime.now().add(const Duration(hours: 1)).millisecondsSinceEpoch ~/ 1000,
    );
    final freshJwt = _makeJwt(
      expSeconds: DateTime.now().add(const Duration(hours: 2)).millisecondsSinceEpoch ~/ 1000,
    );

    SharedPreferences.setMockInitialValues({
      'auth_token': validLookingJwt,
      'refresh_token': 'refresh-1',
      'hr_logged_in': true,
      'hr_auth_token': validLookingJwt,
    });

    int refreshCalls = 0;

    final mockInner = MockClient((request) async {
      if (request.url.path.endsWith('/api/auth/refresh')) {
        refreshCalls++;
        await Future.delayed(const Duration(milliseconds: 20));
        return http_base.Response(
          jsonEncode({
            'success': true,
            'token': freshJwt,
            'refreshToken': 'refresh-2',
          }),
          200,
        );
      }
      if (request.headers['Authorization'] == 'Bearer $validLookingJwt') {
        return http_base.Response('{"message":"jwt expired"}', 401);
      }
      return http_base.Response('{"ok":true}', 200);
    });

    final client = AuthClient(mockInner);
    final responses = await Future.wait([
      client.get(Uri.parse('http://localhost:5001/api/hr/stats')),
      client.get(Uri.parse('http://localhost:5001/api/hr/attendance')),
      client.post(Uri.parse('http://localhost:5001/api/hr/check'), body: '{"a":1}'),
    ]);

    expect(responses.every((r) => r.statusCode == 200), isTrue);
    expect(refreshCalls, 1);

    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('auth_token'), freshJwt);
    expect(prefs.getString('hr_auth_token'), freshJwt);
    expect(prefs.getBool('hr_logged_in'), isTrue);
  });
}
