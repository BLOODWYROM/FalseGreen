import { isDeepStrictEqual } from "node:util";
import {
  proposal, remainingSelections, selectionCategory, type Candidate, type Proposal,
} from "./contracts.ts";
import { independentReview } from "./team.ts";
import { readPrivate, writeAtomic } from "./storage.ts";

export class AlternativeError extends Error {}

// One reservation shared across author modes. Never edit the completed Omega state.
// A crash after dispatch but before persistence consumes the slot, as for a failed call.
export async function alternativeReview(
  dir: string, key: string, calls: number, candidate: Candidate, category: string,
  reserve?: () => void,
): Promise<Proposal> {
  if (calls !== 1) throw new AlternativeError("No remaining Reviewer call budget");
  const categories = remainingSelections(category);
  if (!categories.length) throw new AlternativeError("No other supported selection category");
  const saved = readPrivate(dir, "review.json") as { key: string; review?: Proposal } | undefined;
  const persist = (review?: Proposal) => writeAtomic(dir, "review.json", JSON.stringify({ key, review }));
  let review: Proposal;
  if (saved === undefined) {
    review = await independentReview(candidate, categories, () => {
      reserve?.();
      persist();
    });
    persist(review);
  } else {
    if (saved.key !== key) throw new AlternativeError("Stale alternative review");
    if (!saved.review) throw new AlternativeError("Alternative Reviewer call already consumed");
    review = proposal(JSON.stringify(saved.review), candidate);
    if (!isDeepStrictEqual(review, saved.review)) throw new AlternativeError("Invalid saved alternative");
  }
  if (review.kind === "case" && !categories.includes(selectionCategory(candidate, review) ?? "")) {
    throw new AlternativeError("Repeated or out-of-scope selection category");
  }
  return review;
}
