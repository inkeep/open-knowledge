import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/index-read-schema.ts',
  out: './drizzle-index/read',
});
