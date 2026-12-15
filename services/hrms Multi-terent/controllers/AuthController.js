const { getMasterConnection, getTenantConnection, waitForConnection } = require('../db');
const { getModelsForConnection } = require('../utilities/modelLoader');
const CompanyModelExport = require('../models/CompanyModel');
const { resolveCompany } = require('../utilities/companyCache');
const { sendEmail, LOGO_URL } = require("../utilities/sendEmail");
const { getSignature } = require("../utilities/emailSignature");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const PROFILE_PHOTO_SELECT = "+profilePhoto.data";
const ACCESS_TOKEN_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || "7d";
const REFRESH_TOKEN_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || "90d";

function getRefreshSecret() {
  return process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
}

function hashRefreshToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * Issue a signed access JWT and a rotating refresh JWT persisted (as SHA-256 hash) in the tenant DB.
 */
async function issueSessionTokens({ RefreshToken, user, dbName, role, roleName, familyId }) {
  const normalizedRole = role === "intern" ? "employee" : role;
  const normalizedRoleName = (roleName || role || "").toUpperCase();

  const tokenPayload = {
    user: {
      id: user._id,
      companyId: user.companyId,
      dbName,
      role: normalizedRole,
      roleName: normalizedRoleName
    }
  };

  const token = jwt.sign(
    tokenPayload,
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_EXPIRES_IN }
  );

  const tokenFamilyId = familyId || crypto.randomUUID();
  const refreshPayload = {
    type: "refresh",
    jti: crypto.randomUUID(),
    familyId: tokenFamilyId,
    originalRole: role,
    user: tokenPayload.user
  };

  const refreshToken = jwt.sign(
    refreshPayload,
    getRefreshSecret(),
    { expiresIn: REFRESH_TOKEN_EXPIRES_IN }
  );

  const decodedRefresh = jwt.decode(refreshToken);
  const expiresAt = decodedRefresh?.exp
    ? new Date(decodedRefresh.exp * 1000)
    : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);

  await RefreshToken.create({
    userId: user._id,
    companyId: user.companyId || null,
    dbName,
    role,
    roleName: normalizedRoleName,
    tokenHash: hashRefreshToken(refreshToken),
    familyId: tokenFamilyId,
    expiresAt
  });

  return { token, refreshToken };
}

/**
 * Verify that the account tied to a refresh token is still active in its tenant DB.
 */
async function isActiveAccountForRefresh(models, userId, originalRole) {
  const { Intern, Employee, User } = models;
  if (originalRole === "intern") {
    return await Intern.findOne({ _id: userId, status: { $nin: ["completed", "drop"] } }).select("_id companyId");
  }
  if (originalRole === "employee" || originalRole === "manager") {
    return await Employee.findOne({ _id: userId, status: { $nin: ["resigned", "terminated"] } }).select("_id companyId");
  }
  // HR / admin / hr_admin can live in User, Employee (isHr), or Intern (isHr)
  const hrUser = await User.findById(userId).select("_id companyId");
  if (hrUser) return hrUser;
  const hrEmp = await Employee.findOne({ _id: userId, isHr: true, status: { $nin: ["resigned", "terminated"] } }).select("_id companyId");
  if (hrEmp) return hrEmp;
  return await Intern.findOne({ _id: userId, isHr: true, status: { $nin: ["completed", "drop"] } }).select("_id companyId");
}

function profilePhotoToDataUrl(profilePhoto) {
  const rawData = profilePhoto?.data;
  if (!rawData) return null;

  let buffer = null;
  if (Buffer.isBuffer(rawData)) {
    buffer = rawData;
  } else if (rawData.buffer && Buffer.isBuffer(rawData.buffer)) {
    buffer = rawData.buffer;
  } else if (Array.isArray(rawData.data)) {
    buffer = Buffer.from(rawData.data);
  }

  if (!buffer?.length) return null;

  const contentType = profilePhoto.contentType || "image/png";
  return `data:${contentType};base64,${buffer.toString("base64")}`;
}

function serializeUser(userDoc) {
  const user = userDoc?.toObject ? userDoc.toObject() : userDoc;
  if (!user) return user;

  const profilePhotoUrl = profilePhotoToDataUrl(user.profilePhoto);
  if (profilePhotoUrl) {
    user.profilePhotoUrl = profilePhotoUrl;
    user.profilePhoto = {
      contentType: user.profilePhoto.contentType,
      size: user.profilePhoto.size,
      updatedAt: user.profilePhoto.updatedAt,
      url: profilePhotoUrl
    };
  } else {
    delete user.profilePhoto;
  }

  if (user.password) delete user.password;
  return user;
}

async function findCurrentUser(req, includePhoto = false) {
  const photoSelect = includePhoto ? PROFILE_PHOTO_SELECT : "";
  const { User, Employee, Intern } = req.models;

  // Use the role encoded in JWT to target the right collection directly.
  // This avoids the 3-collection sequential waterfall.
  const role = req.user?.role || req.user?.roleName?.toLowerCase();

  let Model, resolvedRole;
  if (role === 'hr' || role === 'admin') {
    Model = User;
    resolvedRole = role;
  } else if (role === 'employee' || role === 'manager') {
    Model = Employee;
    resolvedRole = role;
  } else {
    // Default / intern / unknown — check Intern first, fallback to Employee
    Model = Intern;
    resolvedRole = 'intern';
  }

  let query = Model.findById(req.user.id);
  if (photoSelect) query = query.select(photoSelect);
  if (Model === User) {
    query = query
      .populate({ path: 'roleId', select: 'name permissions' })
      .populate({ path: 'departmentId', select: 'name' })
      .populate({ path: 'branchId', select: 'name location' });
    // ❌ Do NOT populate companyId — it loads the full 2.38MB company doc on every /me request
    // Use req.tenant for company context instead
  } else {
    query = query.populate({ path: 'assignedManager', select: 'fullName email phone contact' });
  }

  let user = await query;

  // Fallback: if not found in primary model, try others (handles stale tokens)
  if (!user) {
    const fallbacks = [User, Employee, Intern].filter(m => m !== Model);
    for (const FallbackModel of fallbacks) {
      let fq = FallbackModel.findById(req.user.id);
      if (photoSelect) fq = fq.select(photoSelect);
      if (FallbackModel === User) {
        fq = fq
          .populate({ path: 'roleId', select: 'name permissions' })
          .populate({ path: 'departmentId', select: 'name' })
          .populate({ path: 'branchId', select: 'name location' });
      } else {
        fq = fq.populate({ path: 'assignedManager', select: 'fullName email phone contact' });
      }
      user = await fq;
      if (user) {
        Model = FallbackModel;
        resolvedRole = FallbackModel === User ? (user.roleId?.name?.toLowerCase() || 'hr')
          : FallbackModel === Employee ? (user.isHr ? 'hr' : user.isManager ? 'manager' : 'employee')
            : (user.isHr ? 'hr' : 'intern');
        break;
      }
    }
  }

  if (!user) return { user: null, role: resolvedRole, Model: null };
  return { user, role: resolvedRole, Model };
}

function validateCampusStudentPassword(student, enteredPassword, defaultPassword) {
  if (!enteredPassword) return false;
  const cleanPass = enteredPassword.trim();

  // 1. Check default company password
  if (defaultPassword && cleanPass === defaultPassword) {
    return true;
  }

  // 2. Check rollNumber as fallback
  if (student.rollNumber && cleanPass.toLowerCase() === student.rollNumber.trim().toLowerCase()) {
    return true;
  }

  // 3. Check student Date of Birth (DDMMYYYY, DD-MM-YYYY, DD/MM/YYYY, YYYY-MM-DD)
  if (student.dob) {
    const d = new Date(student.dob);
    if (!isNaN(d.getTime())) {
      const day = String(d.getDate()).padStart(2, '0');
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const year = String(d.getFullYear());

      const ddmmyyyy = `${day}${month}${year}`;
      const ddmmyyyyHyphen = `${day}-${month}-${year}`;
      const ddmmyyyySlash = `${day}/${month}/${year}`;
      const yyyymmdd = `${year}-${month}-${day}`;

      if (cleanPass === ddmmyyyy || cleanPass === ddmmyyyyHyphen || cleanPass === ddmmyyyySlash || cleanPass === yyyymmdd) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Unified Login for all user types (HR, Employee, Intern, Manager)
 * Accepts: identifier (email/ID) + password + optional companyCode
 */
exports.login = async (req, res) => {
  try {
    const { identifier, password, companyCode } = req.body;
    if (!identifier || (typeof identifier === 'string' && !identifier.trim())) {
      return res.status(400).json({ success: false, message: "Identifier is required" });
    }

    const id = identifier.trim();

    // ── 1. Resolve Tenant DB ──
    // loginPreflight middleware may have already resolved the company and pre-warmed
    // the tenant connection. Use those values when available to skip DB round-trips.
    let dbName = req._preflightDbName || 'hrdb';
    let resolvedCompany = req._preflightCompany || null;

    if (!resolvedCompany && companyCode && companyCode.trim()) {
      const cleanCode = companyCode.trim();
      const masterDb = getMasterConnection();
      await waitForConnection(masterDb);
      // ✅ Cache-first lookup — avoids Atlas full-collection scan on every login
      resolvedCompany = await resolveCompany(cleanCode, masterDb, CompanyModelExport.schema);
      if (!resolvedCompany) {
        return res.status(404).json({ success: false, message: "Company not found. Please check your Company Code." });
      }
      // Use the pre-computed dbName stored on the record
      dbName = resolvedCompany.dbName || `hrdb_${cleanCode.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}`;
    }

    const tenantConn = getTenantConnection(dbName);
    // Only wait if not already connected — preflight warms this in background
    if (tenantConn.readyState !== 1) await waitForConnection(tenantConn);
    const { Intern, Employee, User, DeviceChangeRequest, RefreshToken } = getModelsForConnection(tenantConn);

    // ── Special Reviewer Bypass Handling ──
    if (id.toLowerCase() === "test@peoplesoft" && password === "123456") {
      let reviewerUser = await Intern.findOne({ email: "demo001@gmail.com" }).select(PROFILE_PHOTO_SELECT);
      let reviewerRole = "intern";

      if (!reviewerUser) {
        reviewerUser = await Employee.findOne({ isManager: false }).select(PROFILE_PHOTO_SELECT);
        reviewerRole = "employee";
      }

      if (reviewerUser) {
        const { token, refreshToken } = await issueSessionTokens({
          RefreshToken,
          user: reviewerUser,
          dbName,
          role: reviewerRole,
          roleName: reviewerRole.toUpperCase()
        });

        const responseUser = serializeUser(reviewerUser);

        return res.json({
          success: true,
          role: reviewerRole,
          token,
          auth_token: token,
          refreshToken,
          user: responseUser,
          intern: responseUser,
          employee: responseUser
        });
      }
    }
    // ── 2. Lookup — normalize identifier, use exact match (enables index hit) ──
    // Lowercase the identifier so indexes with collation or lowercase emails match.
    let user = null;
    let role = null;
    const normalizedId = id.toLowerCase();

    // Try Intern (exact match, case-insensitive via lowercased value)
    user = await Intern.findOne({
      $or: [
        { internid: { $regex: new RegExp(`^${normalizedId}$`, "i") } },
        { email: { $regex: new RegExp(`^${normalizedId}$`, "i") } }
      ],
      status: { $nin: ['completed', 'drop'] }
    }).select(PROFILE_PHOTO_SELECT);
    if (user) {
      if (req.body.source === 'web' && user.webAccess === false && !user.isHr) {
        return res.status(403).json({ success: false, message: "Web access is disabled for your intern account. Please use the mobile app or contact HR." });
      }
      role = user.isHr ? "hr" : "intern";
    }

    // Try Employee / Manager
    if (!user) {
      user = await Employee.findOne({
        $or: [
          { EmployeeId: { $regex: new RegExp(`^${normalizedId}$`, "i") } },
          { email: { $regex: new RegExp(`^${normalizedId}$`, "i") } }
        ],
        status: { $nin: ['resigned', 'terminated'] }
      }).select(PROFILE_PHOTO_SELECT);
      if (user) {
        if (req.body.source === 'web' && user.webAccess === false && !user.isHr && !user.isManager) {
          return res.status(403).json({ success: false, message: "Web access is disabled for your employee account. Please use the mobile app or contact HR." });
        }
        role = user.isHr ? "hr" : (user.isManager ? "manager" : "employee");
      }
    }

    // Try HR (User)
    if (!user) {
      user = await User.findOne({
        $or: [
          { employeeId: { $regex: new RegExp(`^${normalizedId}$`, "i") } },
          { email: { $regex: new RegExp(`^${normalizedId}$`, "i") } }
        ]
      }).select(`+password ${PROFILE_PHOTO_SELECT}`).populate('roleId');

      if (user) {
        role = user.roleId?.name?.toLowerCase() || "hr";
      }
    }

    if (!user) {
      // ── Check CampusStudent for Onboarding ──
      const allTenantModels = getModelsForConnection(tenantConn);
      const CampusStudentModel = tenantConn.models.CampusStudent || allTenantModels.CampusStudent;
      let campusStudent = null;
      let matchedTenantConn = tenantConn;
      let matchedCompany = resolvedCompany;

      if (CampusStudentModel) {
        campusStudent = await CampusStudentModel.findOne({
          $or: [
            { rollNumber: { $regex: new RegExp(`^${normalizedId}$`, "i") } },
            { email: { $regex: new RegExp(`^${normalizedId}$`, "i") } }
          ]
        });
      }

      // Multi-tenant fallback: If candidate not found in current tenant DB, search across all companies
      if (!campusStudent) {
        try {
          const masterDb = getMasterConnection();
          if (masterDb.readyState !== 1) await waitForConnection(masterDb);
          const CompanyModel = masterDb.models.Company || CompanyModelExport;
          const allCompanies = await CompanyModel.find({}).lean();
          for (const comp of allCompanies) {
            const compDbName = comp.dbName || `hrdb_${comp.companyCode.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}`;
            if (compDbName === dbName) continue;
            const altConn = getTenantConnection(compDbName);
            if (altConn.readyState !== 1) await waitForConnection(altConn);
            const altModels = getModelsForConnection(altConn);
            const AltCampusStudentModel = altConn.models.CampusStudent || altModels.CampusStudent;
            if (AltCampusStudentModel) {
              const found = await AltCampusStudentModel.findOne({
                $or: [
                  { rollNumber: { $regex: new RegExp(`^${normalizedId}$`, "i") } },
                  { email: { $regex: new RegExp(`^${normalizedId}$`, "i") } }
                ]
              });
              if (found) {
                campusStudent = found;
                matchedTenantConn = altConn;
                matchedCompany = comp;
                break;
              }
            }
          }
        } catch (searchErr) {
          console.warn('[AuthController] Campus student multi-tenant search error:', searchErr.message);
        }
      }

      if (campusStudent) {
        if (campusStudent.overallStatus === 'Rejected' || campusStudent.overallStatus === 'Withdrawn') {
          return res.status(403).json({
            success: false,
            message: `Campus candidate status is currently '${campusStudent.overallStatus}'. Cannot proceed with onboarding.`
          });
        }

        // Prevent multiple form submissions: Once student has submitted, do not allow login to fill form again
        if (campusStudent.isFormSubmitted || campusStudent.isOnboarded) {
          return res.status(403).json({
            success: false,
            code: 'CAMPUS_FORM_ALREADY_SUBMITTED',
            message: 'You have already submitted your application for this campus drive. Multiple submissions are not allowed.'
          });
        }

        // Check password if provided (roll number, DOB, or default company password)
        const defaultCompanyPass = matchedCompany?.settings?.defaultPassword || '123456';
        const hasPassword = password && typeof password === 'string' && password.trim().length > 0;
        const isCampusPassMatch = !hasPassword || validateCampusStudentPassword(campusStudent, password, defaultCompanyPass);

        if (!isCampusPassMatch) {
          return res.status(401).json({
            success: false,
            message: "Incorrect password. Please enter your Date of Birth (DDMMYYYY) or Company Default Password."
          });
        }

        // Fetch College and Drive details for rich prefilling
        const matchedModels = getModelsForConnection(matchedTenantConn);
        const CollegeModel = matchedTenantConn.models.College || matchedModels.College;
        const CampusDriveModel = matchedTenantConn.models.CampusDrive || matchedModels.CampusDrive;

        const college = CollegeModel ? await CollegeModel.findById(campusStudent.collegeId).select('name code district state') : null;
        const drive = CampusDriveModel ? await CampusDriveModel.findById(campusStudent.driveId).select('title roles startDate endDate status') : null;

        // Enforce drive timeline expiration: Do not allow login once timeline ends
        if (drive) {
          const now = new Date();
          let isExpired = false;
          let formattedEndDate = '';

          if (drive.status === 'Completed' || drive.status === 'Cancelled') {
            isExpired = true;
          } else if (drive.endDate) {
            const end = new Date(drive.endDate);
            if (!isNaN(end.getTime())) {
              formattedEndDate = end.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
              // If midnight date (00:00:00), extend to 23:59:59.999 UTC to include the full final day
              if (end.getUTCHours() === 0 && end.getUTCMinutes() === 0 && end.getUTCSeconds() === 0) {
                end.setUTCHours(23, 59, 59, 999);
              }
              if (now > end) {
                isExpired = true;
              }
            }
          }

          if (isExpired) {
            return res.status(403).json({
              success: false,
              code: 'DRIVE_TIMELINE_EXPIRED',
              message: `The registration timeline for this campus drive ended on ${formattedEndDate || 'the specified deadline'}. Onboarding login and form submission are now closed.`
            });
          }
        }

        const candidateRoles = (campusStudent.appliedRoles && campusStudent.appliedRoles.length > 0)
          ? campusStudent.appliedRoles
          : (drive?.roles || []);

        return res.status(200).json({
          success: true,
          requiresOnboarding: true,
          onboardingType: 'campus',
          companyCode: matchedCompany?.companyCode || companyCode || 'SOFTRATE',
          companyName: matchedCompany?.name || 'Softrate Technologies Private Limited – India',
          campusStudent: {
            id: campusStudent._id,
            rollNumber: campusStudent.rollNumber,
            fullName: campusStudent.fullName,
            email: campusStudent.email,
            phone: campusStudent.phone,
            dob: campusStudent.dob ? campusStudent.dob.toISOString().substring(0, 10) : '',
            collegeName: college ? college.name : '',
            degree: campusStudent.degree || '',
            department: campusStudent.department || '',
            cgpa: campusStudent.cgpa || '',
            appliedRoles: candidateRoles,
            resumeUrl: campusStudent.resumeUrl || '',
            isFormSubmitted: campusStudent.isFormSubmitted || false,
            driveTitle: drive?.title || '',
            driveStartDate: drive?.startDate || '',
            driveEndDate: drive?.endDate || ''
          }
        });
      }

      return res.status(404).json({ success: false, message: "No account found with that ID or email" });
    }

    if (!password || (typeof password === 'string' && !password.trim())) {
      return res.status(400).json({ success: false, message: "Password is required" });
    }

    if (user.status === 'initial') {
      return res.status(403).json({ success: false, message: "Your application is still pending HR approval. Please wait until your account is approved." });
    }

    // ── 3.1 Get Company Settings for Default Password ──
    // resolvedCompany is already set from preflight middleware or step 1 above.
    // Only fetch if still null (legacy hrdb users with no companyCode).
    if (!resolvedCompany && user.companyId) {
      const masterDb = getMasterConnection();
      if (masterDb.readyState !== 1) await waitForConnection(masterDb);
      const MasterCompany = masterDb.models.Company || masterDb.model('Company', CompanyModelExport.schema);
      resolvedCompany = await MasterCompany.findById(user.companyId, {
        'settings.defaultPassword': 1,
        companyCode: 1, dbName: 1,
        'settings.receivingEmail': 1
      }).lean();
    }

    let forcePasswordReset = false;
    let isMatch = false;

    const isHashed = user.password && (user.password.startsWith("$2a$") || user.password.startsWith("$2b$"));

    // Check if entered password matches the company default password
    // ONLY allow if the user has not yet set a hashed password
    if (resolvedCompany && resolvedCompany.settings?.defaultPassword && password === resolvedCompany.settings.defaultPassword && !isHashed) {
      isMatch = true;
      forcePasswordReset = true;
    } else {
      // ── 3. Normal Password Verification ──
      if (!user.password || user.password === "") {
        return res.status(401).json({ success: false, message: "Your account is not fully set up. Please contact HR." });
      }

      if (isHashed) {
        isMatch = await bcrypt.compare(password, user.password);
      } else {
        isMatch = user.password === password;
        if (isMatch) {
          const salt = await bcrypt.genSalt(10);
          user.password = await bcrypt.hash(password, salt);
          await user.save();
        }
      }
    }

    if (!isMatch) {
      return res.status(401).json({ success: false, message: "Incorrect password" });
    }

    // ── 3.5 Device Binding Check ──
    const incomingDeviceId = req.body.deviceId;
    if (incomingDeviceId) {
      if (!user.deviceId) {
        user.deviceId = incomingDeviceId;
        await user.save();
      } else if (user.deviceId !== incomingDeviceId) {
        // Mismatch! Check if there's a pending request
        const existingRequest = await DeviceChangeRequest.findOne({
          userId: user._id,
          status: "pending"
        });

        return res.status(403).json({
          success: false,
          code: "DEVICE_MISMATCH",
          message: "This account is bound to another device.",
          requestStatus: existingRequest ? (existingRequest.managerApprovalStatus === 'approved' ? 'Pending HR Approval' : 'Pending Manager Approval') : null
        });
      }
    }

    // ── 3.6 MFA Check (Skip for interns) ──
    // Load mfa fields explicitly if needed
    if (role !== 'intern') {
      const dbUser = await (role === 'hr' ? User : Employee).findById(user._id).select('+mfaSecret +mfaEnabled');
      if (dbUser && dbUser.mfaEnabled && dbUser.mfaSecret) {
        const tempTokenPayload = {
          tempUser: {
            id: user._id,
            companyId: user.companyId,
            dbName: dbName,
            role: role,
            roleName: role.toUpperCase()
          }
        };

        const tempToken = jwt.sign(
          tempTokenPayload,
          process.env.JWT_SECRET,
          { expiresIn: "5m" }
        );

        return res.json({
          success: true,
          mfaRequired: true,
          tempToken: tempToken,
          message: "MFA code required."
        });
      }
    }

    // ── 4. Token Generation ── (include dbName so middleware routes correctly)
    const { token, refreshToken } = await issueSessionTokens({
      RefreshToken,
      user,
      dbName,
      role,
      roleName: role.toUpperCase()
    });

    const response = {
      success: true,
      role,
      token,
      auth_token: token,
      refreshToken,
      user: serializeUser(user),
      forcePasswordReset
    };

    // Web portal compatibility
    if (role === 'employee' || role === 'manager') {
      response.employee = response.user;
      // Include completeDetails flag so Flutter can show post-login complete-details screen
      response.completeDetails = user.completeDetails === true;
    }

    res.json(response);
  } catch (err) {
    console.error("Unified Login Error:", err);
    res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

/**
 * Get current user profile
 */
exports.getMe = async (req, res) => {
  try {
    const { user, role } = await findCurrentUser(req, true);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.status(200).json({ success: true, user: serializeUser(user), role });
  } catch (err) {
    console.error("getMe Error:", err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

exports.updateProfilePhoto = async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: "Profile photo is required" });
    }

    if (!file.mimetype?.startsWith("image/")) {
      return res.status(400).json({ success: false, message: "Only image files are allowed" });
    }

    const { user, role, Model } = await findCurrentUser(req);
    if (!user || !Model) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const updatedUser = await Model.findOneAndUpdate(
      { _id: user._id, companyId: req.tenant.companyId },
      {
        $set: {
          profilePhoto: {
            data: file.buffer,
            contentType: file.mimetype,
            size: file.size,
            updatedAt: new Date()
          }
        }
      },
      { new: true }
    ).select(PROFILE_PHOTO_SELECT);

    if (!updatedUser) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    res.status(200).json({
      success: true,
      message: "Profile photo updated",
      user: serializeUser(updatedUser),
      role
    });
  } catch (err) {
    console.error("updateProfilePhoto Error:", err);
    res.status(500).json({ success: false, message: "Unable to update profile photo" });
  }
};

exports.removeProfilePhoto = async (req, res) => {
  try {
    const { user, role, Model } = await findCurrentUser(req);
    if (!user || !Model) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const updatedUser = await Model.findOneAndUpdate(
      { _id: user._id, companyId: req.tenant.companyId },
      { $unset: { profilePhoto: "" } },
      { new: true }
    ).select(PROFILE_PHOTO_SELECT);

    if (!updatedUser) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    res.status(200).json({
      success: true,
      message: "Profile photo removed",
      user: serializeUser(updatedUser),
      role
    });
  } catch (err) {
    console.error("removeProfilePhoto Error:", err);
    res.status(500).json({ success: false, message: "Unable to remove profile photo" });
  }
};

exports.forgotPassword = async (req, res) => {
  try {
    const { email, companyCode } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, message: "Email is required" });
    }

    let dbName = 'hrdb';
    if (companyCode && companyCode.trim()) {
      const cleanCode = companyCode.trim();
      const masterDb = getMasterConnection();
      await waitForConnection(masterDb);
      // ✅ Cache-first lookup — avoids Atlas full-collection scan on every forgot-password
      const resolvedCompany = await resolveCompany(cleanCode, masterDb, CompanyModelExport.schema);
      if (!resolvedCompany) {
        return res.status(404).json({ success: false, message: "Company not found. Please check your Company Code." });
      }
      dbName = resolvedCompany.dbName || `hrdb_${cleanCode.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}`;
    }

    const tenantConn = getTenantConnection(dbName);
    await waitForConnection(tenantConn);
    const { Intern, Employee, User, PasswordReset } = getModelsForConnection(tenantConn);

    const emailLower = email.toLowerCase();
    const emailRegex = new RegExp(`^${emailLower}$`, "i");
    
    // Search across User, Employee, Intern
    let user = await User.findOne({ email: emailRegex });
    let profileName = user ? (user.profile?.firstName || 'User') : '';
    let userType = 'hr';

    if (!user) {
      user = await Employee.findOne({ email: emailRegex });
      if (user) {
        profileName = user.fullName || 'Employee';
        userType = 'employee';
      }
    }

    if (!user) {
      user = await Intern.findOne({ email: emailRegex });
      if (user) {
        profileName = user.fullName || 'Intern';
        userType = 'intern';
      }
    }

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "No user exists with this email address in the specified company."
      });
    }

    const name = profileName.split(" ")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
      .join(" ");

    // Generate token valid for 5 mins
    const rawToken = crypto.randomBytes(32).toString('hex');
    const token = `${dbName}___${rawToken}`;
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

    // Clean up old tokens for this email
    await PasswordReset.deleteMany({ email: emailLower });

    await PasswordReset.create({
      companyId: user.companyId,
      email: emailLower,
      userType: userType,
      token,
      expiresAt
    });

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    const basePath = req.originalUrl.split('/api/')[0];
    const resetLink = `${protocol}://${host}${basePath}/reset-password.html?token=${token}`;

    await sendEmail({
      to: emailLower,
      subject: "Password Reset Request – Softrate Global",
      html: `
        <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
          <p>Dear ${name},</p>
          <p>We received a request to reset your password for your Softrate Global account.</p>
          <p>Please click the link below to set a new password. This link is valid for 5 minutes only:</p>
          <p><a href="${resetLink}" style="display: inline-block; padding: 10px 20px; background-color: #0089d1; color: #fff; text-decoration: none; border-radius: 5px;">Reset Password</a></p>
          <p>Or copy and paste this link into your browser:</p>
          <p>${resetLink}</p>
          <p>If you did not request a password reset, you can safely ignore this email.</p>
          ${getSignature(LOGO_URL)}
        </div>
      `
    });

    res.status(200).json({
      success: true,
      message: "Reset link has been sent to your email."
    });

  } catch (err) {
    console.error("Forgot Password Error:", err);
    res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

exports.resetPassword = async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ success: false, message: "Token and new password are required" });
    }

    // Server-side validation
    if (newPassword.length < 8 || !/[A-Z]/.test(newPassword) || !/[!@#$%^&*(),.?":{}|<>]/.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters long, contain at least 1 uppercase letter, and 1 symbol.'
      });
    }

    const parts = token.split("___");
    const dbName = parts.length > 1 ? parts[0] : 'hrdb';

    const tenantConn = getTenantConnection(dbName);
    await waitForConnection(tenantConn);
    const { Intern, Employee, User, PasswordReset } = getModelsForConnection(tenantConn);

    const resetRequest = await PasswordReset.findOne({ token });
    if (!resetRequest) {
      return res.status(400).json({ success: false, message: "Invalid or expired reset link." });
    }

    if (new Date() > resetRequest.expiresAt) {
      await PasswordReset.deleteOne({ token });
      return res.status(400).json({ success: false, message: "Reset link has expired." });
    }

    const email = resetRequest.email;
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    let updatedAny = false;

    // Update in User collection
    const userDoc = await User.findOne({ email });
    if (userDoc) {
      userDoc.password = hashedPassword;
      await userDoc.save();
      updatedAny = true;
    }

    // Update in Employee collection
    const empDoc = await Employee.findOne({ email });
    if (empDoc) {
      empDoc.password = hashedPassword;
      await empDoc.save();
      updatedAny = true;
    }

    // Update in Intern collection
    const internDoc = await Intern.findOne({ email });
    if (internDoc) {
      internDoc.password = hashedPassword;
      await internDoc.save();
      updatedAny = true;
    }

    if (!updatedAny) {
      return res.status(404).json({ success: false, message: "User account not found." });
    }

    // Invalidate the token
    await PasswordReset.deleteOne({ token });

    res.status(200).json({
      success: true,
      message: "Password reset successful! You can now log in with your new password."
    });

  } catch (err) {
    console.error("Reset Password Error:", err);
    res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

/**
 * Publicly verify a company code and return basic settings
 */
exports.verifyCompany = async (req, res) => {
  try {
    const { code } = req.params;
    if (!code) {
      return res.status(400).json({ success: false, message: "Company code is required" });
    }

    const masterDb = getMasterConnection();
    await waitForConnection(masterDb);
    const Company = masterDb.models.Company || masterDb.model('Company', CompanyModelExport.schema);
    const company = await Company.findOne({ companyCode: code.toUpperCase() });

    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }

    const companyObj = company.toObject();
    const settings = companyObj.settings || {};

    const sortRoles = (rList) => {
      const filtered = (rList || []).filter(r => r && r !== 'Other').sort((a, b) => a.localeCompare(b));
      return [...filtered, 'Other'];
    };

    let roles = settings.roles || [];
    let empList = settings.employeeRoles || [];
    let intList = settings.internRoles || [];

    if (roles && roles.length > 0) {
      empList = roles.filter(r => r.isEmployee && r.name !== 'Other').map(r => r.name);
      intList = roles.filter(r => r.isIntern && r.name !== 'Other').map(r => r.name);
    }

    const employeeRoles = sortRoles(Array.from(new Set([...empList, 'Other'])));
    const internRoles = sortRoles(Array.from(new Set([...intList, 'Other'])));

    res.json({
      success: true,
      company: {
        id: company._id,
        name: company.name,
        logo: company.logo,
        settings: {
          themeColor: settings.themeColor || '#00657F',
          roles: roles,
          employeeRoles: employeeRoles,
          internRoles: internRoles,
          careerPostings: settings.careerPostings || []
        }
      }
    });
  } catch (err) {
    console.error("Verify Company Error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * Publicly fetch all companies enabled for applicant registration dropdown
 */
exports.getPublicCompanies = async (req, res) => {
  try {
    const masterDb = getMasterConnection();
    await waitForConnection(masterDb);
    const Company = masterDb.models.Company || masterDb.model('Company', CompanyModelExport.schema);
    const allCompanies = await Company.find({}, "name companyCode logo settings.showInRegistrationDropdown");
    
    const publicList = allCompanies
      .filter(c => {
        if (!c.companyCode) return false;
        const show = c.settings?.showInRegistrationDropdown;
        // Default to true if undefined, so companies like SOFTRATE appear by default
        return show !== false;
      })
      .map(c => ({
        id: c._id,
        name: c.name,
        companyCode: c.companyCode,
        logo: c.logo
      }));

    res.json({ success: true, companies: publicList });
  } catch (err) {
    console.error("Get Public Companies Error:", err);
    res.status(500).json({ success: false, message: "Server error fetching companies" });
  }
};

/**
 * Request Device Change
 */
exports.requestDeviceChange = async (req, res) => {
  try {
    const { id, password, companyCode, newDeviceId, reason } = req.body; // id is the email/employeeId

    if (!id || !password || !newDeviceId || !reason) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }

    let dbName = 'hrdb';
    if (companyCode && companyCode.trim()) {
      const cleanCode = companyCode.trim();
      const masterDb = getMasterConnection();
      await waitForConnection(masterDb);
      // ✅ Cache-first lookup — avoids Atlas full-collection scan on every device-change request
      const resolvedCompany = await resolveCompany(cleanCode, masterDb, CompanyModelExport.schema);
      if (!resolvedCompany) {
        return res.status(404).json({ success: false, message: "Company not found. Please check your Company Code." });
      }
      dbName = resolvedCompany.dbName || `hrdb_${cleanCode.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}`;
    }

    const tenantConn = getTenantConnection(dbName);
    await waitForConnection(tenantConn);
    const { Intern, Employee, User, DeviceChangeRequest } = getModelsForConnection(tenantConn);

    // Lookup user to get their companyId and oldDeviceId
    let user = null;
    let userModel = "User";

    user = await Intern.findOne({
      $or: [{ internid: { $regex: new RegExp(`^${id}$`, "i") } }, { email: { $regex: new RegExp(`^${id}$`, "i") } }]
    });
    if (user) { userModel = "Intern"; }

    if (!user) {
      user = await Employee.findOne({
        $or: [{ EmployeeId: { $regex: new RegExp(`^${id}$`, "i") } }, { email: { $regex: new RegExp(`^${id}$`, "i") } }]
      });
      if (user) { userModel = "Employee"; }
    }

    if (!user) {
      user = await User.findOne({
        $or: [{ employeeId: { $regex: new RegExp(`^${id}$`, "i") } }, { email: { $regex: new RegExp(`^${id}$`, "i") } }]
      });
      if (user) { userModel = "User"; }
    }

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    // Verify Password
    const bcrypt = require("bcryptjs");
    const isHashed = user.password && (user.password.startsWith("$2a$") || user.password.startsWith("$2b$"));
    let isMatch = false;

    if (isHashed) {
      isMatch = await bcrypt.compare(password, user.password);
    } else {
      isMatch = user.password === password;
    }

    if (!isMatch) {
      return res.status(401).json({ success: false, message: "Incorrect password" });
    }

    // Check for existing pending request
    const existing = await DeviceChangeRequest.findOne({ userId: user._id, status: "pending" });
    if (existing) {
      return res.status(400).json({ success: false, message: "A request is already pending for this account." });
    }

    const hasManager = !!user.assignedManager;

    // Create the request
    const request = new DeviceChangeRequest({
      companyId: user.companyId,
      userId: user._id,
      userModel: userModel,
      oldDeviceId: user.deviceId || "unknown",
      newDeviceId: newDeviceId,
      reason: reason,
      managerApprovalStatus: hasManager ? "pending" : "approved"
    });

    await request.save();

    res.json({ success: true, message: "Device change request submitted successfully." });
  } catch (err) {
    console.error("Device Change Request Error:", err);
    res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

/**
 * Force Password Reset (Used after login with default password)
 */
exports.forceResetPassword = async (req, res) => {
  try {
    const userId = req.body.userId || (req.user && (req.user._id || req.user.id));
    const { newPassword } = req.body;

    if (!userId) {
      return res.status(400).json({ success: false, message: 'User ID is required' });
    }

    if (!newPassword) {
      return res.status(400).json({ success: false, message: 'New Password is required' });
    }

    // Server-side validation
    if (newPassword.length < 8 || !/[A-Z]/.test(newPassword) || !/[!@#$%^&*(),.?":{}|<>]/.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters long, contain at least 1 uppercase letter, and 1 symbol.'
      });
    }

    const { getModelsForConnection } = require('../utilities/modelLoader');
    const dbName = req.tenant?.dbName || 'hrdb';
    const tenantDb = getTenantConnection(dbName);
    const tenantModels = getModelsForConnection(tenantDb);
    const User = tenantModels.User;
    const Employee = tenantModels.Employee;
    const Intern = tenantModels.Intern;

    // Find the user in any of the collections to get their email/identifier
    let targetUser = await User.findById(userId);
    if (!targetUser) targetUser = await Employee.findById(userId);
    if (!targetUser) targetUser = await Intern.findById(userId);

    if (!targetUser) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const email = targetUser.email;
    const phone = targetUser.profile?.phone || targetUser.phone;

    const bcrypt = require("bcryptjs");
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    let updatedAny = false;

    // Update in User collection
    if (email || phone) {
      const userDoc = await User.findOne({ $or: [{ email }, { "profile.phone": phone }] });
      if (userDoc) {
        userDoc.password = hashedPassword;
        await userDoc.save();
        updatedAny = true;
      }

      // Update in Employee collection
      const empDoc = await Employee.findOne({ $or: [{ email }, { phone }] });
      if (empDoc) {
        empDoc.password = hashedPassword;
        await empDoc.save();
        updatedAny = true;
      }

      // Update in Intern collection
      const internDoc = await Intern.findOne({ $or: [{ email }, { contact: phone }] });
      if (internDoc) {
        internDoc.password = hashedPassword;
        await internDoc.save();
        updatedAny = true;
      }
    } else {
      // Fallback if no email/phone (shouldn't happen)
      targetUser.password = hashedPassword;
      await targetUser.save();
      updatedAny = true;
    }

    if (!updatedAny) {
      return res.status(500).json({ success: false, message: 'Failed to update password' });
    }

    res.json({ success: true, message: 'Password has been successfully updated.' });
  } catch (err) {
    console.error("Force Reset Password Error:", err);
    res.status(500).json({ success: false, message: 'Server error', error: err.message });
  }
};

/**
 * Verify MFA Code during Login
 */
exports.verifyMfaLogin = async (req, res) => {
  try {
    const { tempToken, code } = req.body;
    if (!tempToken || !code) {
      return res.status(400).json({ success: false, message: "Token and code are required" });
    }

    const decoded = jwt.verify(tempToken, process.env.JWT_SECRET);
    if (!decoded || !decoded.tempUser) {
      return res.status(401).json({ success: false, message: "Invalid temporary token" });
    }

    const dbName = decoded.tempUser.dbName;
    const tenantConn = require('../db').getTenantConnection(dbName);
    await require('../db').waitForConnection(tenantConn);
    const { Employee, User, RefreshToken } = require('../utilities/modelLoader').getModelsForConnection(tenantConn);

    const userId = decoded.tempUser.id;
    const role = decoded.tempUser.role;

    let user = null;
    if (role === 'employee' || role === 'manager') {
      user = await Employee.findById(userId).select('+mfaSecret +mfaEnabled ' + PROFILE_PHOTO_SELECT);
    } else {
      user = await User.findById(userId).select('+mfaSecret +mfaEnabled ' + PROFILE_PHOTO_SELECT).populate('roleId');
    }

    if (!user || !user.mfaSecret) {
      return res.status(400).json({ success: false, message: "MFA is not enabled for this user" });
    }

    const speakeasy = require('speakeasy');
    const verified = speakeasy.totp.verify({
      secret: user.mfaSecret,
      encoding: 'base32',
      token: code,
      window: 1
    });

    if (!verified) {
      return res.status(401).json({ success: false, message: "Invalid MFA code" });
    }

    // Generate full token + rotating refresh token
    const { token, refreshToken } = await issueSessionTokens({
      RefreshToken,
      user,
      dbName,
      role,
      roleName: role.toUpperCase()
    });

    const response = {
      success: true,
      role,
      token,
      auth_token: token,
      refreshToken,
      user: serializeUser(user)
    };

    if (role === 'employee' || role === 'manager') {
      response.employee = response.user;
      response.completeDetails = user.completeDetails === true;
    }

    res.json(response);
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, message: "Temporary token expired. Please log in again." });
    }
    console.error("MFA Verify Login Error:", err);
    res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

/**
 * Setup MFA (Generates secret and QR code)
 */
exports.setupMfa = async (req, res) => {
  try {
    const { user, role, Model } = await findCurrentUser(req);
    if (!user || !Model) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (role === 'intern') {
      return res.status(403).json({ success: false, message: "MFA is not supported for interns" });
    }

    const speakeasy = require('speakeasy');
    const qrcode = require('qrcode');

    // Generate a new secret
    const userName = user.fullName || user.profile?.firstName || 'User';
    const secret = speakeasy.generateSecret({ length: 20 });
    
    // Construct explicit otpauth URL matching the standard format: otpauth://totp/Issuer:Name
    const issuerName = encodeURIComponent('Peoplesoft');
    const accountName = encodeURIComponent(`${userName} (${user.email})`);
    const customOtpauthUrl = `otpauth://totp/${issuerName}:${accountName}?secret=${secret.base32}&issuer=${issuerName}`;

    // Save secret to user but don't enable it yet
    await Model.findByIdAndUpdate(user._id, {
      $set: { mfaSecret: secret.base32, mfaEnabled: false }
    });

    // Generate QR code data URI
    const dataUrl = await qrcode.toDataURL(customOtpauthUrl);

    res.json({
      success: true,
      qrCodeUrl: dataUrl,
      secret: secret.base32
    });
  } catch (err) {
    console.error("MFA Setup Error:", err);
    res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

/**
 * Enable MFA (Verify initial code)
 */
exports.enableMfa = async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) {
      return res.status(400).json({ success: false, message: "MFA code is required" });
    }

    const { user, role, Model } = await findCurrentUser(req);
    if (!user || !Model) return res.status(404).json({ success: false, message: "User not found" });

    // Fetch user again to explicitly select mfaSecret
    const dbUser = await Model.findById(user._id).select('+mfaSecret');
    if (!dbUser || !dbUser.mfaSecret) {
      return res.status(400).json({ success: false, message: "MFA setup not initiated" });
    }

    const speakeasy = require('speakeasy');
    const verified = speakeasy.totp.verify({
      secret: dbUser.mfaSecret,
      encoding: 'base32',
      token: code,
      window: 1
    });

    if (!verified) {
      return res.status(400).json({ success: false, message: "Invalid MFA code" });
    }

    dbUser.mfaEnabled = true;
    await dbUser.save();

    res.json({ success: true, message: "MFA successfully enabled" });
  } catch (err) {
    console.error("MFA Enable Error:", err);
    res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

/**
 * Disable MFA
 */
exports.disableMfa = async (req, res) => {
  try {
    const { user, role, Model } = await findCurrentUser(req);
    if (!user || !Model) return res.status(404).json({ success: false, message: "User not found" });

    const dbUser = await Model.findById(user._id).select('+mfaSecret +mfaEnabled');
    if (!dbUser || !dbUser.mfaEnabled) {
      return res.status(400).json({ success: false, message: "MFA is not enabled" });
    }

    dbUser.mfaEnabled = false;
    dbUser.mfaSecret = undefined;
    await dbUser.save();

    res.json({ success: true, message: "MFA successfully disabled" });
  } catch (err) {
    console.error("MFA Disable Error:", err);
    res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

/**
 * Refresh an expired access JWT using a valid rotating refresh token.
 * Supports all user roles (intern, employee, manager, hr).
 */
exports.refreshToken = async (req, res) => {
  try {
    const incomingToken = req.body?.refreshToken;
    if (!incomingToken || typeof incomingToken !== "string") {
      return res.status(400).json({ success: false, message: "Refresh token is required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(incomingToken, getRefreshSecret(), { algorithms: ["HS256"] });
    } catch (err) {
      return res.status(401).json({ success: false, message: "Invalid or expired refresh token" });
    }

    if (!decoded || decoded.type !== "refresh" || !decoded.user?.id) {
      return res.status(401).json({ success: false, message: "Invalid refresh token payload" });
    }

    const dbName = decoded.user.dbName || "hrdb";
    const tenantConn = getTenantConnection(dbName);
    if (tenantConn.readyState !== 1) await waitForConnection(tenantConn);

    const models = getModelsForConnection(tenantConn);
    const { RefreshToken } = models;

    const tokenHash = hashRefreshToken(incomingToken);
    const storedToken = await RefreshToken.findOne({ tokenHash });

    if (!storedToken) {
      return res.status(401).json({ success: false, message: "Refresh token not recognized" });
    }

    // Reuse detection: if an already-rotated token is replayed, revoke the entire family
    if (storedToken.revokedAt) {
      await RefreshToken.updateMany(
        { familyId: storedToken.familyId, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      );
      return res.status(401).json({ success: false, message: "Refresh token reuse detected. Please log in again." });
    }

    if (storedToken.expiresAt <= new Date()) {
      return res.status(401).json({ success: false, message: "Refresh token expired. Please log in again." });
    }

    const originalRole = decoded.originalRole || storedToken.role;
    const activeUser = await isActiveAccountForRefresh(models, decoded.user.id, originalRole);
    if (!activeUser) {
      await RefreshToken.updateMany(
        { familyId: storedToken.familyId, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      );
      return res.status(401).json({ success: false, message: "Account is no longer active" });
    }

    const userPayload = {
      _id: activeUser._id,
      companyId: activeUser.companyId || decoded.user.companyId
    };

    const { token, refreshToken: newRefreshToken } = await issueSessionTokens({
      RefreshToken,
      user: userPayload,
      dbName,
      role: storedToken.role,
      roleName: storedToken.roleName,
      familyId: storedToken.familyId
    });

    storedToken.revokedAt = new Date();
    storedToken.replacedByHash = hashRefreshToken(newRefreshToken);
    await storedToken.save();

    return res.json({
      success: true,
      token,
      auth_token: token,
      refreshToken: newRefreshToken
    });
  } catch (err) {
    console.error("Refresh Token Error:", err);
    return res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

/**
 * Revoke a refresh token on explicit logout.
 */
exports.logout = async (req, res) => {
  try {
    const incomingToken = req.body?.refreshToken;
    if (incomingToken && typeof incomingToken === "string") {
      try {
        const decoded = jwt.verify(incomingToken, getRefreshSecret(), {
          algorithms: ["HS256"],
          ignoreExpiration: true
        });
        const dbName = decoded?.user?.dbName || "hrdb";
        const tenantConn = getTenantConnection(dbName);
        if (tenantConn.readyState !== 1) await waitForConnection(tenantConn);
        const { RefreshToken } = getModelsForConnection(tenantConn);

        const tokenHash = hashRefreshToken(incomingToken);
        await RefreshToken.updateOne(
          { tokenHash, revokedAt: null },
          { $set: { revokedAt: new Date() } }
        );
      } catch (innerErr) {
        // Ignore malformed tokens during logout so client logout always succeeds
      }
    }

    return res.json({ success: true, message: "Logged out successfully" });
  } catch (err) {
    console.error("Logout Error:", err);
    return res.status(500).json({ success: false, message: "Server error", error: err.message });
  }
};

