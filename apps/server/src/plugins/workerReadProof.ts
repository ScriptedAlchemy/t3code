// tla/plugin-read-proof.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** Whether the last proof still stands for the one before the next read. */
export interface ReadProof {
  proven: boolean;
}

/**
 * The steps of one read whose result may be sent: proofs of the checkout around it. The proof after
 * one read is also the proof before the next, once: starting a read uses it up, so a read or a proof
 * that fails leaves none.
 */
export function startProvedRead(proof: ReadProof): ReadonlyArray<"prove" | "read"> {
  const steps = proof.proven ? (["read", "prove"] as const) : (["prove", "read", "prove"] as const);
  proof.proven = false;
  return steps;
}

/** Call once every step has passed. */
export function finishProvedRead(proof: ReadProof) {
  proof.proven = true;
}
