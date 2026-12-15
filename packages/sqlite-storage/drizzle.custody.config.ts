import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/local-projection/daemon-custody-schema.ts',
  out: './drizzle-custody',
});
