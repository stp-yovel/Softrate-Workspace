const mongoose = require("mongoose");

const RefreshTokenSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: "Company", required: false, index: true },
  dbName: { type: String, required: true, default: "hrdb" },
  role: { type: String, required: true },
  roleName: { type: String, required: true },
  tokenHash: { type: String, required: true, unique: true, index: true },
  familyId: { type: String, required: true, index: true },
  revokedAt: { type: Date, default: null },
  replacedByHash: { type: String, default: null },
  expiresAt: { type: Date, required: true },
  createdAt: { type: Date, default: Date.now }
});

// Automatically purge expired refresh token records
RefreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// Multi-Tenant Proxy Wrapper
function _RefreshTokenProxyTarget() {}

function _getRefreshTokenModel() {
  const { getTenantConnection } = require("../db");
  const { getModelsForConnection } = require("../utilities/modelLoader");
  const { tenantLocalStorage } = require("../utilities/tenantContext");
  const store = tenantLocalStorage ? tenantLocalStorage.getStore() : null;
  const dbName = store && store.dbName ? store.dbName : "hrdb";
  const connection = getTenantConnection(dbName);
  const models = getModelsForConnection(connection);
  return models["RefreshToken"];
}

module.exports = new Proxy(_RefreshTokenProxyTarget, {
  get(target, prop) {
    if (prop === "name") return "RefreshToken";
    if (prop === "schema") return RefreshTokenSchema;
    if (prop === "_name") return "RefreshToken";
    if (prop === "_schema") return RefreshTokenSchema;
    const actualModel = _getRefreshTokenModel();
    if (!actualModel) throw new Error("Model RefreshToken not found for current tenant");
    if (typeof actualModel[prop] === "function") return actualModel[prop].bind(actualModel);
    return actualModel[prop];
  },
  construct(target, args) {
    const actualModel = _getRefreshTokenModel();
    if (!actualModel) throw new Error("Model RefreshToken not found for current tenant");
    return new actualModel(...args);
  }
});
