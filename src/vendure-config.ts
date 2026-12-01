import { AdminUiPlugin } from "@vendure/admin-ui-plugin";
import { AssetServerPlugin } from "@vendure/asset-server-plugin";
import {
    DefaultGuestCheckoutStrategy,
    DefaultJobQueuePlugin,
    DefaultSchedulerPlugin,
    DefaultSearchPlugin,
    dummyPaymentHandler,
    VendureConfig,
} from "@vendure/core";
import { DashboardPlugin } from "@vendure/dashboard/plugin";
import { defaultEmailHandlers, EmailPlugin, FileBasedTemplateLoader, } from "@vendure/email-plugin";
import { GraphPilotPlugin } from "@graphpilot/vendure-plugin";
import { GraphiqlPlugin } from "@vendure/graphiql-plugin";
import { HardenPlugin } from "@vendure/harden-plugin";
import path from "path";
import { DemoCmsPlugin } from './plugins/demo-cms/demo-cms.plugin';
import { DemoLoginPlugin } from './plugins/demo-login/demo-login.plugin';
import { DemoModePlugin } from "./plugins/demo-mode/demo-mode-plugin";
import { DemoUserPlugin } from './plugins/demo-user/demo-user.plugin';
import { LandingPagePlugin } from "./plugins/landing-page/landing-page-plugin";
import { isPublicMode, isReadonlyMode } from './tenant-config';
import "dotenv/config";

const VENDURE_BASE_URL = process.env.VENDURE_BASE_URL || "https://demo.vendure.io";
const FRONTEND_BASE_URL = process.env.FRONTEND_BASE_URL || "https://demo.vendure.io/storefront";

/**
 * Database: SQLite by default (local dev, `npm run dev:local`), Postgres with DB_TYPE=postgres
 * (Docker deployment, see deploy/). Postgres never synchronizes the schema at runtime unless
 * DB_SYNCHRONIZE=true; the schema comes from the seed (populate or restored dump).
 */
export const DB_TYPE: "better-sqlite3" | "postgres" =
    process.env.DB_TYPE === "postgres" ? "postgres" : "better-sqlite3";

const dbConnectionOptions: VendureConfig["dbConnectionOptions"] =
    DB_TYPE === "postgres"
        ? {
            type: "postgres",
            host: process.env.DB_HOST ?? "localhost",
            port: process.env.DB_PORT ? +process.env.DB_PORT : 5432,
            database: process.env.DB_NAME ?? "vendure",
            username: process.env.DB_USER ?? "vendure",
            password: process.env.DB_PASSWORD ?? "",
            schema: process.env.DB_SCHEMA ?? "public",
            synchronize: process.env.DB_SYNCHRONIZE === "true",
            logging: false,
        }
        : {
            type: "better-sqlite3",
            synchronize: true,
            logging: false,
            database: path.join(__dirname, "../vendure.sqlite"),
        };

const envList = (value: string | undefined, fallback: string[]) =>
    value ? value.split(",").map(v => v.trim()).filter(Boolean) : fallback;
const envBool = (value: string | undefined, fallback: boolean) =>
    value === undefined || value === "" ? fallback : value === "true";

export const config: VendureConfig = {
    apiOptions: {
        port: process.env.PORT ? +process.env.PORT : 3000,
        // Two proxy hops: the GraphPilot edge, then Traefik. `true` would trust any
        // X-Forwarded-For a client sends and let it bypass IP-based rate limits. Set it to 1 if
        // the shop is served without GraphPilot in front.
        trustProxy: 2
    },
    authOptions: {
        cookieOptions: {
            secret: process.env.COOKIE_SECRET ?? 'SuperSecret',
        },
        requireVerification: true,
        tokenMethod: ["cookie", "bearer", "api-key"],
        superadminCredentials: {
            identifier: process.env.SUPERADMIN_USERNAME ?? "superadmin",
            password: process.env.SUPERADMIN_PASSWORD ?? "superadmin",
        },
    },
    dbConnectionOptions,
    // Pins the default channel token so a fresh seed gets the same token as the GraphPilot
    // cache config and export. Unset: Vendure keeps whatever token the database has.
    defaultChannelToken: process.env.DEFAULT_CHANNEL_TOKEN || undefined,
    paymentOptions: {
        paymentMethodHandlers: [dummyPaymentHandler],
    },
    orderOptions: {
        guestCheckoutStrategy: new DefaultGuestCheckoutStrategy({
            allowGuestCheckouts: true,
            allowGuestCheckoutForRegisteredCustomers: false,
        })
    },
    customFields: {},
    plugins: [
        DefaultJobQueuePlugin,
        AssetServerPlugin.init({
            route: "assets",
            assetUploadDir: path.join(__dirname, "../static/assets"),
            assetUrlPrefix: `${VENDURE_BASE_URL}/assets/`,
        }),
        DefaultSearchPlugin.init({
            indexStockStatus: true,
            indexCurrencyCode: true,
        }),
        DefaultSchedulerPlugin.init({}),
        HardenPlugin.init({
            maxQueryComplexity: 4500,
            // "dev" keeps introspection & GraphiQL available, since the demo
            // API is meant to be explored. Query complexity limits still apply.
            apiMode: "dev",
        }),
        LandingPagePlugin,
        GraphiqlPlugin.init(),
        DashboardPlugin.init({
            route: 'admin',
            appDir: path.join(__dirname, '../dist/dashboard')
        }),
        DemoModePlugin.init({}),
        // Log-only by default: without GRAPHPILOT_LOG_ONLY=false purges are only logged.
        // Credentials are optional; without them the plugin logs purges anyway.
        GraphPilotPlugin.init({
            logOnly: envBool(process.env.GRAPHPILOT_LOG_ONLY, true),
            serviceId: process.env.GRAPHPILOT_SERVICE_ID || undefined,
            apiKey: process.env.GRAPHPILOT_API_KEY || undefined,
            signingKey: process.env.GRAPHPILOT_SIGNING_KEY || undefined,
            requireSignature: envBool(process.env.GRAPHPILOT_REQUIRE_SIGNATURE, false),
            bypassToken: process.env.GRAPHPILOT_BYPASS_TOKEN || undefined,
            cache: {
                channels: envList(process.env.GRAPHPILOT_CACHE_CHANNELS, ["facyu7u3ua2yvlbafgub", "uk-channel"]),
                languages: ["en", "de"],
                currencies: ["USD", "EUR", "GBP"],
            },
        }),

        // Conditional plugins (PUBLIC mode only)
        ...(isPublicMode() ? [
            DemoLoginPlugin.init(),
            DemoCmsPlugin.init({}),
            AdminUiPlugin.init({
                route: "legacy-admin",
                port: 3002,
                adminUiConfig: {
                    apiHost: "auto",
                    apiPort: "auto",
                },
            }),
            EmailPlugin.init({
                route: "mailbox",
                handlers: defaultEmailHandlers,
                templateLoader: new FileBasedTemplateLoader(
                    path.join(__dirname, "../static/email/templates")
                ),
                outputPath: path.join(__dirname, "../static/email/output"),
                globalTemplateVars: {
                    fromAddress: '"Vendure Demo Store" <noreply@vendure.io>',
                    verifyEmailAddressUrl:
                        `${FRONTEND_BASE_URL}/account/verify`,
                    passwordResetUrl:
                        `${FRONTEND_BASE_URL}/account/reset-password`,
                    changeEmailAddressUrl:
                        `${FRONTEND_BASE_URL}/account/change-email-address`,
                },
                devMode: true,
            }),
        ] : []),

        // Conditional plugins (READONLY mode only)
        ...(isReadonlyMode() ? [
            DemoUserPlugin.init({}),
            // Emails are generated and discarded: no dev mailbox, which would publish every
            // verification and password reset link on the public demo host.
            EmailPlugin.init({
                transport: { type: "none" },
                handlers: defaultEmailHandlers,
                templateLoader: new FileBasedTemplateLoader(
                    path.join(__dirname, "../static/email/templates")
                ),
                globalTemplateVars: {
                    fromAddress: '"Vendure Store" <noreply@vendure.io>',
                    verifyEmailAddressUrl:
                        `${FRONTEND_BASE_URL}/verify`,
                    passwordResetUrl:
                        `${FRONTEND_BASE_URL}/reset-password`,
                    changeEmailAddressUrl:
                        `${FRONTEND_BASE_URL}/account/profile`,
                },
            }),
        ] : []),

    ],
};
