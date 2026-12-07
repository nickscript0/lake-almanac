import { existsSync } from 'fs';

/**
 * Loads environment variables from `.env.local`, then `.env` (if present), using Node's
 * built-in `process.loadEnvFile`. Variables already set in the environment are not overridden,
 * and `.env.local` wins over `.env`, matching the previous dotenv behaviour.
 */
export function loadEnvFiles(files: string[] = ['.env.local', '.env']): void {
    for (const file of files) {
        if (existsSync(file)) {
            process.loadEnvFile(file);
        }
    }
}
