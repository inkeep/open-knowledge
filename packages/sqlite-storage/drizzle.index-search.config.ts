import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/index-search-schema.ts',
  out: './drizzle-index/search',
});
