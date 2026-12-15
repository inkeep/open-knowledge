import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/local-search-schema.ts',
  out: './drizzle-local/search',
});
