// Client code that evals import checks the page's protocol. The DOM lib would also add a global `Option`.
declare var location: { readonly protocol: string } | undefined;
