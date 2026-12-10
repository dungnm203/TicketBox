import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiApp } from '../app.factory.js';
import { buildOpenApiDocument } from '../common/swagger/setup-swagger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main(): Promise<void> {
  const app = await createApiApp();
  try {
    const document = buildOpenApiDocument(app);
    const outPath = path.resolve(__dirname, '../../../../docs/api/openapi.json');
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    const pathCount = Object.keys(document.paths ?? {}).length;
    console.log(`Exported OpenAPI document (${pathCount} paths) to ${outPath}`);
  } finally {
    await app.close();
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((error: unknown) => {
    console.error('Failed to export OpenAPI document:', error);
    process.exit(1);
  });
