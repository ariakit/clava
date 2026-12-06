---
"clava": patch
---

Recipe output cache

Recipes created with [`cv`](https://clava.style/docs/reference/cv) now cache their output by prop values. A later call with the same variant values, `class`, `className`, and `style` returns the cached output and does not resolve the variants again, so components that render again with the same props do less work. A call skips the cache when one of these props holds an object or a function, except a `style` object of primitive values.

Function variants, computed `defaultVariants`, [`refine`](https://clava.style/docs/reference/refine) callbacks, and the `transformClass` option of [`create`](https://clava.style/docs/reference/create) don't run again for a cached call. They must not have side effects, and their result must depend only on their arguments. If one of them reads a value that can change, such as a theme setting, pass that value as a variant prop instead.
