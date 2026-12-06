// Stand-in MCP server with fixed data, so the harness runs before the real MCP server exists and
// every run sees the same catalog. Tool names match the agent_queries.tool check constraint;
// keep the argument shapes in sync with the real server once it lands.
//
//   npm run fixture                  -> http://127.0.0.1:8787/mcp
//   FIXTURE_LATENCY_MS=1200 ...      -> slow tools on purpose, to rehearse the latency checks
import http from "node:http";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const STORES = [
  { slug: "cafe-puerto", name: "Café Puerto", city: "Valparaíso", profile: "Tostaduría de especialidad. Tuesta los martes y despacha a todo Chile." },
  { slug: "libreria-andes", name: "Librería Andes", city: "Viña del Mar", profile: "Librería independiente con foco en literatura latinoamericana." },
];

const PRODUCTS = [
  { id: "p-molinillo-hario", store: "cafe-puerto", name: "Molinillo manual Hario Skerton", price_clp: 39990, description: "Molinillo de café manual con muelas cerámicas." },
  { id: "p-prensa-bodum", store: "cafe-puerto", name: "Prensa francesa Bodum 1 L", price_clp: 24990, description: "Cafetera de émbolo para 8 tazas." },
  { id: "p-etiopia-250", store: "cafe-puerto", name: "Café en grano Etiopía Yirgacheffe 250 g", price_clp: 12990, description: "Tueste medio, notas florales. Tostado esta semana." },
  { id: "p-chemex-6", store: "cafe-puerto", name: "Chemex 6 tazas", price_clp: 54990, description: "Cafetera de filtro de vidrio, incluye 100 filtros." },
  { id: "p-descafeinado-250", store: "cafe-puerto", name: "Café descafeinado en grano 250 g", price_clp: 13990, description: "Descafeinado por proceso de agua suiza." },
  { id: "p-rayuela", store: "libreria-andes", name: "Rayuela, Julio Cortázar", price_clp: 15990, description: "Novela. Edición de bolsillo." },
];

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
const delay = () => new Promise((r) => setTimeout(r, Number(process.env.FIXTURE_LATENCY_MS ?? 0)));
const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

function buildServer() {
  const server = new McpServer({ name: "dadi-fixture", version: "0.1.0" });

  server.registerTool(
    "search_products",
    {
      description: "Busca productos en el catálogo de las tiendas por texto libre. Devuelve id, nombre, precio en pesos chilenos y tienda.",
      inputSchema: {
        q: z.string().describe("Lo que busca el cliente, en sus palabras. Ej: 'molinillo de café manual'"),
        max_results: z.number().int().min(1).max(10).optional().describe("Máximo de resultados, por defecto 5"),
      },
    },
    async ({ q, max_results }) => {
      await delay();
      const terms = norm(q).split(/\W+/).filter((t) => t.length > 2);
      const hits = PRODUCTS.map((p) => ({ p, score: terms.filter((t) => norm(`${p.name} ${p.description}`).includes(t)).length }))
        .filter((h) => h.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, max_results ?? 5)
        .map(({ p }) => ({ id: p.id, name: p.name, price_clp: p.price_clp, store: p.store }));
      return json(hits);
    },
  );

  server.registerTool(
    "get_product_details",
    {
      description: "Devuelve el detalle completo de un producto a partir de su id (obtenido con search_products).",
      inputSchema: { product_id: z.string().describe("Id del producto, ej: 'p-molinillo-hario'") },
    },
    async ({ product_id }) => {
      await delay();
      const p = PRODUCTS.find((x) => x.id === product_id);
      if (!p) return { ...json({ error: `No existe el producto ${product_id}` }), isError: true };
      return json(p);
    },
  );

  server.registerTool(
    "list_stores",
    { description: "Lista las tiendas disponibles con su slug, nombre y ciudad.", inputSchema: {} },
    async () => {
      await delay();
      return json(STORES.map(({ slug, name, city }) => ({ slug, name, city })));
    },
  );

  server.registerTool(
    "get_store_profile",
    {
      description: "Devuelve el perfil de una tienda (descripción, ciudad) a partir de su slug.",
      inputSchema: { slug: z.string().describe("Slug de la tienda, ej: 'cafe-puerto'") },
    },
    async ({ slug }) => {
      await delay();
      const s = STORES.find((x) => x.slug === slug);
      if (!s) return { ...json({ error: `No existe la tienda ${slug}` }), isError: true };
      return json(s);
    },
  );

  return server;
}

export async function startFixture(port = 0): Promise<{ url: string; close: () => Promise<void> }> {
  const httpServer = http.createServer(async (req, res) => {
    if (!req.url?.startsWith("/mcp")) {
      res.writeHead(404).end();
      return;
    }
    // Stateless mode: a fresh server per request keeps runs independent of each other.
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) => httpServer.listen(port, "127.0.0.1", resolve));
  const addr = httpServer.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await startFixture(Number(process.env.PORT ?? 8787));
  console.log(`Fixture MCP server on ${url}`);
}
