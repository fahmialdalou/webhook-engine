import { defineConfig } from 'prisma/config';

try {
  process.loadEnvFile();
} catch {
  // .env is optional; CI and containers inject variables directly.
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env['DATABASE_URL'] ?? '' },
});
