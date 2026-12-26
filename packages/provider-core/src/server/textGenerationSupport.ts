import { TextGenerationOperation } from "@t3tools/contracts/server";

export interface TextGenerationSupport {
  readonly supportsInvestigation: boolean;
  readonly supportsBlindEvaluation?: boolean;
}

export function supportedTextGenerationOperations(options: TextGenerationSupport) {
  return TextGenerationOperation.literals.filter(
    (operation) =>
      (operation !== "generateReviewGuide" || options.supportsInvestigation) &&
      (operation !== "generateModelEvaluation" || options.supportsBlindEvaluation === true),
  );
}
