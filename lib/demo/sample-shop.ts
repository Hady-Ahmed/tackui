import type { QueryResult } from "@/lib/tools/query-result";

export const sampleStoreInsightsQuestion = {
  id: "products",
  label: "Store insights",
  description: "Find your best sellers in an interactive chart. Export the data or inspect the SQL.",
  text: "Which products drove the most revenue in December?",
} as const;

export const sampleQuestions = [
  sampleStoreInsightsQuestion,
  { id: "weekly", label: "Weekly trends", description: "Compare collections over time and zoom in on the weeks that matter.", text: "Show weekly revenue by collection." },
  { id: "returns", label: "Search your documents", description: "Get answers from your own knowledge base, with the source attached.", text: "Can a customer return a personalized order?" },
  { id: "research", label: "Research & email", description: "Search the web, read the sources, and turn the findings into an email you can review.", text: "Research how to pitch our moss glaze mug and draft a launch note for the shop team." },
  { id: "image", label: "Generate an image", description: "Create a product photo in Chat and download it for your next listing or campaign.", text: "Create a square product photo for our moss glaze mug with soft window light." },
] as const;

export type SampleQuestion = (typeof sampleQuestions)[number];
export type SampleQuestionId = SampleQuestion["id"];

export type SampleToolStep = { label: string; detail: string };

export const sampleResearch = {
  query: "handmade mug listing product photos pottery gift",
  sources: [
    { title: "Market notes · Gifts for slow mornings", excerpt: "For everyday gifts, pair one practical detail (like capacity) with a concrete use, such as a first cup of coffee." },
    { title: "Seller field guide · Photographing pottery", excerpt: "A neutral background and soft directional light help show glaze variation. Keep the handle visible in the lead photo." },
  ],
};

export const sampleEmail = {
  to: "team@sample-shop.example",
  subject: "Launch idea for the moss glaze mug",
  body: "Hi team,\n\nLet’s position the moss glaze mug as an everyday gift for slow mornings. Lead with the photo in soft light, with the handle visible so shoppers can see the shape. In the listing, call out the 12 oz capacity and the variations in the hand-applied glaze.\n\nCould you review the lead image before we schedule the launch?",
};

const source = "Sample shop sales";
const weeks = ["2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"];
const products = [
  { name: "Moss glaze mug", collection: "ceramics", revenue: [420, 680, 620, 740, 1120, 1450, 1360, 770] },
  { name: "Speckled bowl", collection: "ceramics", revenue: [450, 410, 380, 550, 720, 980, 810, 540] },
  { name: "Linen apron", collection: "textiles", revenue: [340, 520, 610, 530, 690, 820, 910, 580] },
  { name: "Woven tea towel", collection: "textiles", revenue: [240, 270, 360, 420, 510, 640, 670, 400] },
  { name: "Cedar candle", collection: "home", revenue: [580, 470, 690, 780, 890, 920, 1230, 510] },
  { name: "Oak tray", collection: "home", revenue: [220, 330, 290, 410, 520, 590, 740, 350] },
] as const;

const decemberStart = "2026-12-01";
const decemberEnd = "2027-01-01";
const rowLimit = 25;
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

const productSales: QueryResult = {
  source,
  columns: ["product", "revenue_usd"],
  rows: products.map(({ name, revenue }) => ({
    product: name,
    revenue_usd: revenue.reduce((total, amount, index) => weeks[index] >= decemberStart && weeks[index] < decemberEnd
      ? total + amount : total, 0),
  })).sort((a, b) => b.revenue_usd - a.revenue_usd || a.product.localeCompare(b.product)),
  truncated: false,
  chart: { kind: "bar", title: "December revenue by product", x: "product", series: ["revenue_usd"] },
  query_details: {
    row_limit: rowLimit,
    sql: `SELECT product, SUM(revenue_usd) AS revenue_usd
FROM shop.weekly_sales
WHERE week_start >= DATE '${decemberStart}'
  AND week_start < DATE '${decemberEnd}'
GROUP BY product
ORDER BY revenue_usd DESC, product
LIMIT ${rowLimit};`,
  },
};

const weeklySales: QueryResult = {
  source,
  columns: ["week_start", "ceramics", "textiles", "home"],
  rows: weeks.map((week, index) => {
    const row = { week_start: week, ceramics: 0, textiles: 0, home: 0 };
    for (const { collection, revenue } of products) row[collection] += revenue[index];
    return row;
  }),
  truncated: false,
  chart: { kind: "line", title: "Weekly revenue by collection in USD", x: "week_start", series: ["ceramics", "textiles", "home"] },
  query_details: {
    row_limit: rowLimit,
    sql: `SELECT week_start,
       SUM(revenue_usd) FILTER (WHERE collection = 'ceramics') AS ceramics,
       SUM(revenue_usd) FILTER (WHERE collection = 'textiles') AS textiles,
       SUM(revenue_usd) FILTER (WHERE collection = 'home') AS home
FROM shop.weekly_sales
GROUP BY week_start
ORDER BY week_start
LIMIT ${rowLimit};`,
  },
};

export const sampleReturnPolicy = {
  title: "Shop returns policy",
  section: "Personalized orders",
  excerpt: "We accept returns of unused standard items within 30 days of delivery. Personalized items are final sale. If a personalized item arrives damaged or differs from the order, contact the shop within 7 days so we can arrange a replacement or refund.",
};

type SampleAnswer = {
  text: string;
  result?: QueryResult;
  document?: typeof sampleReturnPolicy;
  steps?: readonly SampleToolStep[];
  preview?: "email" | "image";
};

export const sampleAnswers: Record<SampleQuestion["id"], SampleAnswer> = {
  products: {
    text: `The ${productSales.rows[0].product} led December sales at ${money.format(Number(productSales.rows[0].revenue_usd))} in revenue. The chart shows how it compared with the other products.`,
    result: productSales,
  },
  weekly: {
    text: "Ceramics led throughout December. Home goods peaked the week of December 21. Use the legend to show or hide each collection.",
    result: weeklySales,
  },
  returns: {
    text: "Personalized orders are final sale. If the item arrives damaged or differs from what the customer ordered, they have 7 days to contact the shop for a replacement or refund.",
    document: sampleReturnPolicy,
  },
  research: {
    text: "The sample sources point to a simple pitch for the mug as an everyday gift. I pulled the photo and copy ideas into a draft for the shop team.",
    steps: [
      { label: "Search the web", detail: `The sample search for “${sampleResearch.query}” returned two relevant results.` },
      { label: "Read both sources", detail: "The search results supplied the two sources below. One recommended pairing capacity with a daily use. The other recommended soft light and a clear view of the handle." },
      { label: "Draft an email", detail: "Used both findings to suggest a lead photo, an everyday-gift angle, and the mug’s 12 oz capacity in the draft." },
    ],
    preview: "email",
  },
  image: {
    text: "Here’s a square listing photo with the moss glaze and the handle in view. Open the image for a closer look or download it.",
    steps: [
      { label: "Read the product brief", detail: "Moss-green glaze, a rounded handle, and a hand-thrown stoneware shape." },
      { label: "Generate a product photo", detail: "Used those details to create a square photo on cream stone in soft window light." },
    ],
    preview: "image",
  },
};
