import {INestApplication} from '@nestjs/common';
import {
    bootstrap,
    ChannelService,
    CustomerService,
    CurrencyCode,
    GlobalSettingsService,
    isGraphQlErrorResult,
    JobQueueService,
    LanguageCode,
    OrderService,
    ProductService,
    ProductVariantService,
    RequestContextService,
    Permission,
    TransactionalConnection,
    User
} from '@vendure/core';
import {populate} from '@vendure/core/cli';
import {config, DB_TYPE} from './vendure-config';
import {DemoUserService} from './plugins/demo-user/services/demo-user.service';
import {getTenantMode, isPublicMode, isReadonlyMode} from './tenant-config';
import {execFile} from 'child_process';
import fs from 'fs-extra';
import path from 'path';
import {promisify} from 'util';
import {Client} from 'pg';

const CACHE_DIR = '../data-cache';
const PG_DUMP_FILE = 'vendure.pgdump';
const execFileAsync = promisify(execFile);
let app: INestApplication;

// Allow graceful restarts by pm2. See http://pm2.keymetrics.io/docs/usage/signals-clean-restart/#graceful-stop
process.on('SIGINT', async () => {
    if (app) {
        return app.close()
            .then(
                () => {
                    process.exit(0)
                },
                (err) => {
                    process.exit(1)
                }
            );
    }
});


export async function resetServer() {
    console.log(`[${(new Date()).toISOString()}] Starting Vendure in ${getTenantMode().toUpperCase()} mode`);
    if (app) {
        await app.close();
    }
    return prepareServer()
        .then(async () => {
            app = await startServer();
            await app.get(JobQueueService).start();
        })
}

/**
 * Resets the database and assets to the pristine demo state.
 * With `ifEmpty`, does nothing when the database already holds a Vendure schema
 * (used by the Docker seed job, which runs on every `docker compose up`).
 * With `fresh`, ignores the cache, populates from scratch and replaces the cache
 * (needed after changing the seed, the superadmin credentials or the Vendure version).
 */
export async function prepareServer(options: { ifEmpty?: boolean; fresh?: boolean } = {}) {
    console.log(`[${(new Date()).toISOString()}] Preparing Vendure in ${getTenantMode().toUpperCase()} mode (database: ${DB_TYPE})`);
    if (options.ifEmpty && !(await isDatabaseEmpty())) {
        console.log('Database already seeded, skipping reset (run without --if-empty to reset)');
        return;
    }
    console.log(`[${(new Date()).toISOString()}] Resetting Vendure server to a pristine condition...`);
    return clean()
        .then(() => {
            if (cacheExists() && !options.fresh) {
                return resetFromCache();
            } else {
                return populateServer().then(() => cachePopulatedContent(options.fresh));
            }
        })
}

export async function startServer() {
    return bootstrap(config)
        .catch(err => {
            // tslint:disable-next-line:no-console
            console.log(err);
            throw err;
        });
}

/**
 * Cleans up the database (sqlite file or Postgres schema) and assets.
 * Asset directories are emptied rather than removed, so they can be Docker volume mount points.
 */
async function clean() {
    console.log(`Cleaning up data`);
    if (DB_TYPE === 'postgres') {
        const schema = pgSchema();
        await withPg(client => client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; CREATE SCHEMA "${schema}";`));
    } else {
        await fs.remove('vendure.sqlite');
    }
    await fs.emptyDir('static/assets');
    await fs.remove('static/import-assets');
}

async function isDatabaseEmpty(): Promise<boolean> {
    if (DB_TYPE === 'postgres') {
        const result = await withPg(client =>
            client.query(`SELECT to_regclass($1) IS NULL AS empty`, [`"${pgSchema()}".channel`]));
        return result.rows[0].empty;
    }
    return !fs.existsSync(path.join(__dirname, '../vendure.sqlite'));
}

function pgSchema() {
    return process.env.DB_SCHEMA ?? 'public';
}

/** Connection settings for `pg` and for the pg_dump / pg_restore CLIs (PG* env vars). */
function pgEnv(): NodeJS.ProcessEnv {
    return {
        ...process.env,
        PGHOST: process.env.DB_HOST ?? 'localhost',
        PGPORT: process.env.DB_PORT ?? '5432',
        PGDATABASE: process.env.DB_NAME ?? 'vendure',
        PGUSER: process.env.DB_USER ?? 'vendure',
        PGPASSWORD: process.env.DB_PASSWORD ?? '',
    };
}

async function withPg<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const env = pgEnv();
    const client = new Client({
        host: env.PGHOST,
        port: Number(env.PGPORT),
        database: env.PGDATABASE,
        user: env.PGUSER,
        password: env.PGPASSWORD,
    });
    await client.connect();
    try {
        return await fn(client);
    } finally {
        await client.end();
    }
}

/**
 * Runs the Vendure CLI `populate` command
 */
function populateServer() {
    console.log('Populating');
    return populate(
        () => {
            return bootstrap({
                ...config,
                authOptions: {
                    ...config.authOptions,
                    requireVerification: false,
                },
                dbConnectionOptions: {
                    ...config.dbConnectionOptions,
                    synchronize: true,
                },
                importExportOptions: {
                    importAssetsDir: getVendureCreateAsset('assets/images'),
                },
            })
                .then(async (app) => {
                    await app.get(JobQueueService).start();
                    return app;
                });
        },
        getVendureCreateAsset('assets/initial-data.json'),
        getVendureCreateAsset('assets/products.csv'),
    ).then((app) => createTestCustomer(app).then(() => app))
        .then((app) => createUkChannel(app).then(() => app))
        .then((app) => createDemoAdministrators(app).then(() => app))
        .then((app) => configureDefaultChannel(app).then(() => app))
        .then((app) => seedEuroPrices(app).then(() => app))
        .then(app => app.close());
}

function getVendureCreateAsset(fileName: string): string {
    return path.join(
        path.dirname(require.resolve('@vendure/create')), fileName
    );
}

/**
 * Copies the pristine database and product images from the cached directory.
 */
async function resetFromCache() {
    console.log('Re-populating from cache');
    if (DB_TYPE === 'postgres') {
        await execFileAsync('pg_restore', [
            '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction',
            '--dbname', pgEnv().PGDATABASE as string,
            path.join(__dirname, `${CACHE_DIR}/${PG_DUMP_FILE}`),
        ], {env: pgEnv()});
    } else {
        await fs.copy(path.join(__dirname, `${CACHE_DIR}/vendure.sqlite`), path.join(__dirname, '../vendure.sqlite'));
    }
    await fs.copy(path.join(__dirname, `${CACHE_DIR}/static/assets`), path.join(__dirname, '../static/assets'));
}

/**
 * Saves the populated database and product images to a cache directory
 */
async function cachePopulatedContent(overwrite = false) {
    if (!cacheExists() || overwrite) {
        console.log('Saving populated data to cache');
        if (DB_TYPE === 'postgres') {
            await fs.ensureDir(path.join(__dirname, CACHE_DIR));
            await execFileAsync('pg_dump', [
                '--format', 'custom', '--no-owner', '--no-privileges',
                '--file', path.join(__dirname, `${CACHE_DIR}/${PG_DUMP_FILE}`),
            ], {env: pgEnv()});
        } else {
            await fs.copy(path.join(__dirname, '../vendure.sqlite'), path.join(__dirname, `${CACHE_DIR}/vendure.sqlite`));
        }
        await fs.emptyDir(path.join(__dirname, `${CACHE_DIR}/static/assets`));
        await fs.copy(path.join(__dirname, '../static/assets'), path.join(__dirname, `${CACHE_DIR}/static/assets`));
    }
}

/**
 * The cache counts as present when the database snapshot for the current DB_TYPE exists.
 * (The cache directory itself may be an empty Docker volume.)
 */
function cacheExists() {
    const file = DB_TYPE === 'postgres' ? PG_DUMP_FILE : 'vendure.sqlite';
    return fs.existsSync(path.join(__dirname, `${CACHE_DIR}/${file}`));
}

/**
 * Creates a test customer
 */
async function createTestCustomer(app: INestApplication) {
    const customerService = app.get(CustomerService);
    const requestContextService = app.get(RequestContextService);
    const orderService = app.get(OrderService);
    const connection = app.get(TransactionalConnection);
    const ctx = await requestContextService.create({apiType: 'admin'});


    console.log('Creating test customer');
    const customer = await customerService.create(ctx, {
        firstName: 'Rio',
        lastName: 'Zephyr',
        emailAddress: 'test@vendure.io',
    }, 'test');
    if (isGraphQlErrorResult(customer)) {
        return;
    }
    const addressInput = {
        fullName: 'Rio Zephyr',
        streetLine1: '253 North Avenue',
        city: 'Malcolm',
        province: 'South Westcott',
        postalCode: '133002',
        countryCode: 'US',
        defaultBillingAddress: true,
        defaultShippingAddress: true,
        phoneNumber: '03342 4488822',
    }
    await customerService.createAddress(ctx, customer.id, addressInput)
    const order = await orderService.create(ctx, customer.user?.id);
    await pause(1000);
    const variantIds = [67, 77, 23];
    for (const id of variantIds) {
        await orderService.addItemToOrder(ctx, order.id, id, 1);
    }
    await orderService.setShippingAddress(ctx, order.id, addressInput);
    await orderService.setShippingMethod(ctx, order.id, [1]);
    await orderService.transitionToState(ctx, order.id, 'ArrangingPayment');
    await pause(1000);
    const completedOrder = await connection.withTransaction(ctx, txCtx =>
        orderService.addPaymentToOrder(txCtx, order.id, {
            method: 'standard-payment',
            metadata: {},
        })
    );
    await pause(1000);
    if (!isGraphQlErrorResult(completedOrder)) {
        await orderService.settlePayment(ctx, completedOrder.payments?.[0].id);
        console.log(`Created Order ${completedOrder.code}`);
    } else {
        console.log(`Failed to complete Order`);
    }

}

/**
 * Creates demo administrators with custom roles
 */
async function createDemoAdministrators(app: INestApplication) {
    if (isPublicMode()) {
        return;
    }

    const demoUserService = app.get(DemoUserService);

    const storybookUsername = process.env.STORYBOOK_USERNAME;
    const storybookPassword = process.env.STORYBOOK_PASSWORD;

    if (storybookUsername && storybookPassword) {
        console.log('Creating demo administrator');
        // This is the user required for the Storybook docs
        // to be able to access the data needed to render the list/detail
        // components at storybook.vendure.io
        await demoUserService.createDemoAdministrators(
            'Storybook User',
            [Permission.ReadCatalog, Permission.ReadSettings],
            'Storybook',
            'User',
            storybookUsername,
            storybookPassword,
        );
        console.log('Demo administrator created');
    }
}

/**
 * Adds EUR currency and German language to the default channel
 */
async function configureDefaultChannel(app: INestApplication) {
    if (isPublicMode()) {
        return;
    }

    const channelService = app.get(ChannelService);
    const requestContextService = app.get(RequestContextService);
    const ctx = await requestContextService.create({apiType: 'admin'});

    console.log('Enabling German language in global settings');
    const globalSettingsService = app.get(GlobalSettingsService);
    await globalSettingsService.updateSettings(ctx, {
        availableLanguages: [LanguageCode.en, LanguageCode.de],
    });

    console.log('Configuring default channel with EUR and German');
    const defaultChannel = await channelService.getDefaultChannel(ctx);
    await channelService.update(ctx, {
        id: defaultChannel.id,
        availableCurrencyCodes: [CurrencyCode.USD, CurrencyCode.EUR],
        availableLanguageCodes: [LanguageCode.en, LanguageCode.de],
    });
}

/**
 * GraphPilot demo setup, same result as scripts/graphpilot-setup.ts but part of the seed:
 * a second channel (token `uk-channel`, GBP, en + de) with the first 12 products at ~0.8x
 * of their USD price.
 */
async function createUkChannel(app: INestApplication) {
    if (isPublicMode()) {
        return;
    }
    const channelService = app.get(ChannelService);
    const productService = app.get(ProductService);
    const requestContextService = app.get(RequestContextService);
    const ctx = await requestContextService.create({apiType: 'admin'});

    console.log('Creating uk-channel (GBP) for the GraphPilot demo');
    const defaultChannel = await channelService.getDefaultChannel(ctx);
    const channel = await channelService.create(ctx, {
        code: 'uk',
        token: 'uk-channel',
        defaultLanguageCode: LanguageCode.en,
        availableLanguageCodes: [LanguageCode.en, LanguageCode.de],
        pricesIncludeTax: false,
        defaultCurrencyCode: CurrencyCode.GBP,
        availableCurrencyCodes: [CurrencyCode.GBP],
        defaultTaxZoneId: defaultChannel.defaultTaxZone.id,
        defaultShippingZoneId: defaultChannel.defaultShippingZone.id,
    });
    if (isGraphQlErrorResult(channel)) {
        throw new Error(`Could not create uk-channel: ${channel.message}`);
    }
    // Assigning products to a channel checks the caller's permissions on the target channel,
    // so this step runs as the superadmin (whose role was just given the new channel).
    const superadmin = await app.get(TransactionalConnection).rawConnection.getRepository(User).findOne({
        where: {identifier: config.authOptions.superadminCredentials?.identifier ?? 'superadmin'},
        relations: ['roles', 'roles.channels'],
    });
    if (!superadmin) {
        throw new Error('Superadmin user not found');
    }
    const adminCtx = await requestContextService.create({apiType: 'admin', user: superadmin});
    const {items} = await productService.findAll(adminCtx, {take: 12, sort: {id: 'ASC'}});
    await productService.assignProductsToChannel(adminCtx, {
        channelId: channel.id,
        productIds: items.map(p => p.id),
        priceFactor: 0.8,
    });
    console.log(`Assigned ${items.length} products to uk-channel with GBP prices`);
}

/**
 * Seeds EUR prices for all product variants based on their existing USD price
 */
async function seedEuroPrices(app: INestApplication) {
    if (isPublicMode()) {
        return;
    }

    const productVariantService = app.get(ProductVariantService);
    const channelService = app.get(ChannelService);
    const requestContextService = app.get(RequestContextService);
    const ctx = await requestContextService.create({apiType: 'admin'});

    const defaultChannel = await channelService.getDefaultChannel(ctx);

    console.log('Seeding EUR prices for all product variants');
    const {items, totalItems} = await productVariantService.findAll(ctx, {take: 500});
    for (const variant of items) {
        const prices = await productVariantService.getProductVariantPrices(ctx, variant.id);
        const usdPrice = prices.find(p => p.currencyCode === CurrencyCode.USD);
        if (usdPrice) {
            // Convert USD to EUR with a ~0.93 rate (93 cents per dollar)
            const eurPrice = Math.round(usdPrice.price * 0.93);
            await productVariantService.createOrUpdateProductVariantPrice(
                ctx, variant.id, eurPrice, defaultChannel.id, CurrencyCode.EUR,
            );
        }
    }
    console.log(`Seeded EUR prices for ${items.length} variants`);
}

// Used to make the order history items follow in the correct sequence.
function pause(durationInMs: number) {
    return new Promise(resolve => setTimeout(resolve, durationInMs));
}
