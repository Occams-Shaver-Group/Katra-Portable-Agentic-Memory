/**
 * Knowledge graph route service — the route-facing access point for the
 * knowledge-graph factory. Routes must not import the memory block directly
 * (routes -> memory is a forbidden boundary edge), so `routes/graph-routes.ts`
 * imports these getters from here.
 */

export {
  getCompactionQueueService,
  getMemorySynthesisService,
  getSemanticMemoryService,
} from '../memory/knowledge-graph-factory.js';
