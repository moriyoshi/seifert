import {
  MemoryOrchestrator,
  runOrchestratorContract,
} from "./orchestrator-contract.js";

runOrchestratorContract("memory", () => {
  const orchestrator = new MemoryOrchestrator();
  return {
    orchestrator,
    openGate: (jobId) => orchestrator.openGate(jobId),
    inspect: async (jobId) => {
      const workflow = orchestrator.workflows.get(jobId);
      return workflow
        ? {
            state: workflow.state,
            outcomes: workflow.outcomes,
            starts: workflow.starts,
          }
        : { state: "absent", outcomes: [], starts: 0 };
    },
  };
});
