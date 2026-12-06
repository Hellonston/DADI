// Mastra instance of DADI mapping: `npx mastra dev` serves it (Studio, API), and the CLI imports it directly.
import { Mastra } from "@mastra/core/mastra";
import { mappingAgent } from "./agent.js";
import { mapSiteWorkflow } from "./workflow.js";

export const mastra = new Mastra({
  agents: { mappingAgent },
  workflows: { mapSiteWorkflow },
});
