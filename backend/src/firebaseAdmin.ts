import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

import {
  cert,
  getApps,
  initializeApp,
} from "firebase-admin/app";

import {
  getMessaging,
} from "firebase-admin/messaging";

dotenv.config();

const configuredCredentialPath =
  process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
  process.env.GOOGLE_APPLICATION_CREDENTIALS;

if (!configuredCredentialPath) {
  throw new Error(
    "No se configuró FIREBASE_SERVICE_ACCOUNT_PATH ni GOOGLE_APPLICATION_CREDENTIALS."
  );
}

const credentialPath = path.isAbsolute(
  configuredCredentialPath
)
  ? configuredCredentialPath
  : path.resolve(
      process.cwd(),
      configuredCredentialPath
    );

if (!fs.existsSync(credentialPath)) {
  throw new Error(
    `No se encontró la clave privada de Firebase en: ${credentialPath}`
  );
}

const projectId =
  process.env.FIREBASE_PROJECT_ID ||
  process.env.GOOGLE_CLOUD_PROJECT ||
  "jlbs-seguridad";

const firebaseApp =
  getApps().length > 0
    ? getApps()[0]
    : initializeApp({
        credential: cert(credentialPath),
        projectId,
      });

export const firebaseMessaging =
  getMessaging(firebaseApp);

console.log(
  `🔥 Firebase Admin conectado al proyecto: ${projectId}`
);