import { fileURLToPath } from 'node:url';

const ENV_FILE = fileURLToPath(new URL('./.env', import.meta.url));

export function loadProjectEnv() {
  try {
    process.loadEnvFile(ENV_FILE);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}
