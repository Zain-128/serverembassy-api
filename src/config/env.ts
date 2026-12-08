import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(4000),
  MONGODB_URI: z.string().min(1),
  /** Folder for admin image uploads; must survive deploys. */
  UPLOAD_DIR: z.string().optional(),
  /** Public origin of this API, used to build upload URLs (e.g. https://api.example.com). */
  PUBLIC_API_URL: z.string().optional(),
  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().default("7d"),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  POWERLINE_STRIPE_SECRET_KEY: z.string().optional(),
  POWERLINE_STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  POWERLINE_STRIPE_WEBHOOK_SECRET: z.string().optional(),
  SERVEREMBASSY_STRIPE_SECRET_KEY: z.string().optional(),
  SERVEREMBASSY_STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  SERVEREMBASSY_STRIPE_WEBHOOK_SECRET: z.string().optional(),
  LUCKYGIRL_STRIPE_SECRET_KEY: z.string().optional(),
  LUCKYGIRL_STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  LUCKYGIRL_STRIPE_WEBHOOK_SECRET: z.string().optional(),
  SERVEREMBASSY_FEDEX_CLIENT_ID: z.string().optional(),
  SERVEREMBASSY_FEDEX_CLIENT_SECRET: z.string().optional(),
  SERVEREMBASSY_FEDEX_ACCOUNT_NUMBER: z.string().optional(),
  SERVEREMBASSY_FEDEX_ENVIRONMENT: z.enum(["production", "sandbox"]).default("production"),
  SERVEREMBASSY_FEDEX_SHIPPER_STREET: z.string().default("7901 4th St. N Ste 300"),
  SERVEREMBASSY_FEDEX_SHIPPER_CITY: z.string().default("St. Petersburg"),
  SERVEREMBASSY_FEDEX_SHIPPER_STATE: z.string().default("FL"),
  SERVEREMBASSY_FEDEX_SHIPPER_ZIP: z.string().default("33702"),
  SERVEREMBASSY_FEDEX_SHIPPER_COUNTRY: z.string().default("US"),
  POWERLINE_FEDEX_CLIENT_ID: z.string().optional(),
  POWERLINE_FEDEX_CLIENT_SECRET: z.string().optional(),
  POWERLINE_FEDEX_ACCOUNT_NUMBER: z.string().optional(),
  POWERLINE_FEDEX_ENVIRONMENT: z.enum(["production", "sandbox"]).default("production"),
  POWERLINE_FEDEX_SHIPPER_STREET: z.string().default("1317 Edgewater Dr Suite #6089"),
  POWERLINE_FEDEX_SHIPPER_CITY: z.string().default("Orlando"),
  POWERLINE_FEDEX_SHIPPER_STATE: z.string().default("FL"),
  POWERLINE_FEDEX_SHIPPER_ZIP: z.string().default("32804"),
  POWERLINE_FEDEX_SHIPPER_COUNTRY: z.string().default("US"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  corsOrigins: parsed.data.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
  isDev: parsed.data.NODE_ENV === "development",
};
