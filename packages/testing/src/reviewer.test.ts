import {
  runReviewerContract,
  scriptedReviewerFixture,
} from "./reviewer-contract.js";

// The reference fake passes its own contract, so the contract asks for nothing a fake cannot do.
runReviewerContract("scripted", scriptedReviewerFixture);
