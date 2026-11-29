/**
 * GraphPilot local test setup (idempotent). Run against a running server:
 *   npx tsx scripts/graphpilot-setup.ts
 *
 * Creates a second channel (token `uk-channel`, GBP, en + de) and assigns the
 * first N products to it with GBP prices. German on the default channel is
 * already configured by the demo seed (src/reset-server.ts, configureDefaultChannel).
 * Re-run after every demo reset (`npm run dev` / `npm run prepare:demo` wipes the DB).
 */
const API = process.env.VENDURE_ADMIN_API ?? 'http://localhost:3000/admin-api';
const USER = process.env.SUPERADMIN_USERNAME ?? 'superadmin';
const PASS = process.env.SUPERADMIN_PASSWORD ?? 'superadmin';
const CHANNEL_TOKEN = 'uk-channel';
const PRODUCT_COUNT = 12;

let bearer = '';

async function gql(query: string, variables: Record<string, unknown> = {}, channelToken?: string) {
    const res = await fetch(API, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
            ...(channelToken ? { 'vendure-token': channelToken } : {}),
        },
        body: JSON.stringify({ query, variables }),
    });
    const token = res.headers.get('vendure-auth-token');
    if (token) bearer = token;
    const json: any = await res.json();
    if (json.errors) throw new Error(JSON.stringify(json.errors));
    return json.data;
}

async function main() {
    const login = await gql(
        `mutation($u:String!,$p:String!){ login(username:$u,password:$p){ __typename ... on ErrorResult{message} } }`,
        { u: USER, p: PASS },
    );
    if (login.login.__typename !== 'CurrentUser') throw new Error(`Login failed: ${login.login.message}`);

    // Channel
    const { channels } = await gql(`{ channels { items { id token } } }`);
    let channel = channels.items.find((c: any) => c.token === CHANNEL_TOKEN);
    if (!channel) {
        const { defaultChannel } = await (async () => {
            const d = await gql(`{ channels { items { id code defaultTaxZone{id} defaultShippingZone{id} } } }`);
            return { defaultChannel: d.channels.items.find((c: any) => c.code === '__default_channel__') };
        })();
        const res = await gql(
            `mutation($i:CreateChannelInput!){ createChannel(input:$i){ __typename ... on Channel{id token} ... on ErrorResult{message} } }`,
            {
                i: {
                    code: 'uk',
                    token: CHANNEL_TOKEN,
                    defaultLanguageCode: 'en',
                    availableLanguageCodes: ['en', 'de'],
                    pricesIncludeTax: false,
                    defaultCurrencyCode: 'GBP',
                    availableCurrencyCodes: ['GBP'],
                    defaultTaxZoneId: defaultChannel.defaultTaxZone.id,
                    defaultShippingZoneId: defaultChannel.defaultShippingZone.id,
                },
            },
        );
        if (res.createChannel.__typename !== 'Channel') throw new Error(res.createChannel.message);
        channel = res.createChannel;
        console.log(`Created channel ${channel.token} (id ${channel.id})`);
    } else {
        console.log(`Channel ${CHANNEL_TOKEN} exists (id ${channel.id})`);
    }

    // Assign products (idempotent: assigning again is a no-op)
    const { products } = await gql(`query($n:Int){ products(options:{take:$n,sort:{id:ASC}}){ items{ id variants{ id price } } } }`, { n: PRODUCT_COUNT });
    await gql(
        `mutation($i:AssignProductsToChannelInput!){ assignProductsToChannel(input:$i){ id } }`,
        { i: { channelId: channel.id, productIds: products.items.map((p: any) => p.id) } },
    );
    // GBP prices in the UK channel (~0.8 of USD base price)
    const variants = products.items.flatMap((p: any) => p.variants);
    await gql(
        `mutation($i:[UpdateProductVariantInput!]!){ updateProductVariants(input:$i){ id } }`,
        { i: variants.map((v: any) => ({ id: v.id, price: Math.round(v.price * 0.8) })) },
        CHANNEL_TOKEN,
    );
    console.log(`Assigned ${products.items.length} products / ${variants.length} variants to ${CHANNEL_TOKEN} with GBP prices`);
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
