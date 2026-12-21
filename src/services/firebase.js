const admin = require('firebase-admin');

let app = null;
let firestore = null;
const USERS_COLLECTION = process.env.FIRESTORE_USERS_COLLECTION || 'slipsmart_users';

function initialize() {
  if (app || !process.env.FIREBASE_PROJECT_ID) return;

  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  let credential;
  if (serviceAccount) {
    let parsed;
    try {
      parsed = JSON.parse(serviceAccount);
    } catch {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must contain valid JSON.');
    }
    credential = admin.credential.cert(parsed);
  } else {
    try {
      credential = admin.credential.applicationDefault();
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new Error(
          'Firebase Admin credentials are unavailable. Set FIREBASE_SERVICE_ACCOUNT_JSON in the deployment environment.'
        );
      }
      throw error;
    }
  }

  app = admin.initializeApp({
    credential,
    projectId: process.env.FIREBASE_PROJECT_ID,
  });
  firestore = admin.firestore(app);
}

function isConfigured() {
  return Boolean(process.env.FIREBASE_PROJECT_ID);
}

function clientConfig() {
  return {
    apiKey: process.env.FIREBASE_API_KEY || '',
    authDomain: process.env.FIREBASE_AUTH_DOMAIN || '',
    projectId: process.env.FIREBASE_PROJECT_ID || '',
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET || '',
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '',
    appId: process.env.FIREBASE_APP_ID || '',
  };
}

async function verifyIdToken(idToken) {
  initialize();
  if (!app) throw new Error('Firebase authentication is not configured.');
  return admin.auth(app).verifyIdToken(idToken);
}

async function getUserProfile(uid) {
  initialize();
  if (!firestore) return null;
  const snapshot = await firestore.collection(USERS_COLLECTION).doc(uid).get();
  return snapshot.exists ? snapshot.data() : null;
}

async function getUserByEmail(email) {
  initialize();
  if (!app) throw new Error('Firebase authentication is not configured.');
  try {
    return await admin.auth(app).getUserByEmail(email);
  } catch (err) {
    if (err.code === 'auth/user-not-found') return null;
    throw err;
  }
}

async function createUserProfile(uid, data) {
  initialize();
  if (!firestore) return;
  await firestore.collection(USERS_COLLECTION).doc(uid).set(data, { merge: true });
}

async function createUserInvite(email, name) {
  initialize();
  if (!app) throw new Error('Firebase authentication is not configured.');
  const auth = admin.auth(app);
  const user = await auth.createUser({ email, displayName: name, emailVerified: false });
  try {
    const passwordResetLink = await auth.generatePasswordResetLink(email);
    return { uid: user.uid, passwordResetLink };
  } catch (err) {
    await auth.deleteUser(user.uid);
    throw err;
  }
}

async function deleteUser(uid) {
  initialize();
  if (!app) throw new Error('Firebase authentication is not configured.');
  await admin.auth(app).deleteUser(uid);
}

module.exports = {
  isConfigured,
  clientConfig,
  verifyIdToken,
  getUserProfile,
  getUserByEmail,
  createUserProfile,
  createUserInvite,
  deleteUser,
};