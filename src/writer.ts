import { join } from 'path';
import { strToU8, zipSync } from 'fflate';
import { mkdir, writeFile } from 'fs/promises';

export async function writeZippedStringToFile(folderPath: string, filenameWithoutExt: string, fileText: string) {
    await mkdir(folderPath, { recursive: true });
    const writePath = join(folderPath, `${filenameWithoutExt}.zip`);
    const b: Uint8Array = zipSync({ [`${filenameWithoutExt}.json`]: strToU8(fileText) }, { level: 6 });
    await writeFile(writePath, b);
    console.log(`Wrote`, writePath);
}
