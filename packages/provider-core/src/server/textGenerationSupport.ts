import { TextGenerationOperation } from "@t3tools/contracts";

export interface TextGenerationSupport {
  readonly supportsInvestigation: boolean;
  readonly supportsBlindEvaluation?: boolean;
  readonly supportsConversationSummary?: boolean;
}

export function supportedTextGenerationOperations(options: TextGenerationSupport) {
  return TextGenerationOperation.literals.filter(
    (operation) =>
      (operation !== "generateReviewGuide" || options.supportsInvestigation) &&
      (operation !== "generateModelEvaluation" || options.supportsBlindEvaluation === true) &&
      (operation !== "generateConversationSummary" ||
        options.supportsConversationSummary !== false),
  );
}
