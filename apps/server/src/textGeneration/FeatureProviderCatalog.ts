/** A picker read can outlive a catalog update. Keep each still-current offer independently. */
export function currentProviderOffers<Offer extends { readonly instance: unknown }>(
  offers: ReadonlyArray<Offer>,
  liveInstances: ReadonlyArray<Offer["instance"]>,
  isCurrent: (offer: Offer) => boolean,
): ReadonlyArray<Offer> {
  const live = new Set(liveInstances);
  return offers.filter((offer) => live.has(offer.instance) && isCurrent(offer));
}
