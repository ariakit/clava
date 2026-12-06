---
"clava": patch
---

Recipe output cache

Recipes created with [`cv`](https://clava.style/docs/reference/cv) now cache their output by prop values, so components that render again with the same props do less work. In the repository's benchmarks, which call a recipe with the same props each time, a call is about 1.9x faster for a plain recipe and up to 12x faster for an extended recipe whose [`refine`](https://clava.style/docs/reference/refine) callback or computed default changes a variant.

A later call with the same variant values, `class`, `className`, and `style` returns the cached output and does not resolve the variants again. A call skips the cache when one of these props holds an object or a function, except a `style` object of primitive values. A call that skips or misses the cache does more work than before, because it reads its props into a new object, and a miss also stores the result. The minified bundle is about 1.2 kB larger, or 0.5 kB gzipped.

Function variants, computed `defaultVariants`, [`refine`](https://clava.style/docs/reference/refine) callbacks, and the `transformClass` option of [`create`](https://clava.style/docs/reference/create) don't run again for a cached call. They must not have side effects, and their result must depend only on their arguments. If one of them reads a value that can change, such as a theme setting, pass that value as a variant prop instead.
