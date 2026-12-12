import { K } from './storage.js';
import { credentialMethods } from './credentials.js';
import { gh, gistEnsure } from './drives.js';
import { hashPassword } from './crypto.js';
import { legacyContext, legacySyncMethods } from './legacy-sync.js';
import { localSaveMethods } from './local-saves.js';
import { loginMethods } from './login.js';
import { oauthMethods } from './oauth.js';
import { onChange } from './events.js';
import { providerMethods } from './providers.js';
import { sessionMethods, sessionToken } from './session.js';
import { siteIdentityMethods } from './site-identity.js';
import { siteSaveMethods } from './site-saves.js';

// 游戏会给这个对象的读写方法安装加密包装，所有模块须使用同一个对象。
const Account = { version: '1.1.0', onChange, sessionToken };
Object.assign(Account,
  sessionMethods(Account),
  loginMethods(Account),
  credentialMethods(Account),
  siteIdentityMethods(Account),
  localSaveMethods(Account),
  siteSaveMethods(Account),
  providerMethods(Account),
  oauthMethods(Account),
  legacySyncMethods(Account),
);

// Existing leaderboard and legacy clients still use these helpers.
Account._internal = {
  gh, K, hashPassword,
  gistEnsure(token, ctx, create) {
    return gistEnsure(token, ctx || legacyContext(Account), create);
  },
};
window.DSHAccount = Account;
