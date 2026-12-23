/**
 * "Products changed" signal. Models fire it on every product write; the API server listens
 * (scripts don't), so the Google feed can be rebuilt soon after staff change something.
 */
type Listener = () => void;
const listeners = new Set<Listener>();

export function productsChanged() {
  for (const l of listeners) l();
}

export function onProductsChanged(l: Listener) {
  listeners.add(l);
  return () => listeners.delete(l);
}
