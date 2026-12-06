import clsx, { type ClassValue as ClsxClassValue } from "clsx";
import {
  DEBUG_ATTRIBUTE,
  formatDebugAttribute,
  isDebugEnabled,
} from "./debug.ts";
import {
  REFINE_UNSTABLE_TRACKING_WINDOW,
  type VariantChange,
  accumulateUnstableVariantChanges,
  captureCreationFrame,
  warnRefineLimit,
} from "./refine-warning.ts";
import type {
  AnyRecipe,
  ClassPropValue,
  ClassValue,
  DefaultVariants,
  ExtendableVariants,
  HTMLCSSProperties,
  HTMLObjProps,
  HTMLProps,
  InferredRecipe,
  JSXCSSProperties,
  JSXProps,
  KeySourceRecipe,
  MergeVariants,
  ModalRecipe,
  Recipe,
  RecipeLike,
  RecipeProps,
  RecipeResult,
  Refine,
  SplitPropsFunction,
  StyleClassProps,
  StyleClassValue,
  StyleValue,
  VariantValues,
  Variants,
} from "./types.ts";
import {
  getOwn,
  hasOwn,
  htmlObjStyleToStyleValue,
  htmlStyleToStyleValue,
  styleValueToHTMLObjStyle,
  styleValueToHTMLStyle,
} from "./utils.ts";

// Internal compute path: pushes the variant classes contributed by this
// recipe (and its extends chain) into `classesOut` and merges any styles
// into `styleOut`. Base class is handled by callers via RecipeMeta.baseClass
// to avoid string-parsing round trips. Both outputs are mutated in place to
// avoid intermediate allocations.
type ComputeFn = (
  resolved: Record<string, unknown>,
  userVariantProps: Record<string, unknown>,
  skipKeys: Set<string> | null,
  skipValues: Record<string, Set<string>> | null,
  classesOut: ClsxClassValue[],
  styleOut: StyleValue,
) => Record<string, unknown>;

type ComputeOnceFn = (
  resolved: Record<string, unknown>,
  userVariantProps: Record<string, unknown>,
  skipKeys: Set<string> | null,
  skipValues: Record<string, Set<string>> | null,
  classesOut: ClsxClassValue[],
  styleOut: StyleValue,
  protection?: RefineProtection | null,
  defaultResolved?: Record<string, unknown>,
  renderOnly?: boolean,
  pass?: RefinePass | null,
) => Record<string, unknown>;

type ResolveRefineFn = (
  resolved: Record<string, unknown>,
  userVariantProps: Record<string, unknown>,
  filterOwnVariants?: boolean,
) => Record<string, unknown>;

type ResolveRefineOnceFn = (
  resolved: Record<string, unknown>,
  userVariantProps: Record<string, unknown>,
  filterOwnVariants?: boolean,
  protection?: RefineProtection | null,
  defaultResolved?: Record<string, unknown>,
  pass?: RefinePass | null,
  renderOnly?: boolean,
) => Record<string, unknown>;

type ComputedDefaultVariantFn = (
  defaultValue: unknown,
  variants: Readonly<Record<string, unknown>>,
) => unknown;

// Internal metadata stored on recipes but hidden from public types.
interface RecipeMeta {
  identity?: object;
  extends?: RecipeMeta[];
  rebuild?: (extensions: RecipeMeta[]) => RecipeMeta;
  baseClass: string;
  staticDefaults: Record<string, unknown>;
  // Performs a single compute pass for extending recipes, returning the
  // resolved variants while pushing classes and styles into the output values.
  compute: ComputeOnceFn;
  // Set only when this recipe's chain has computed defaults or `refine`.
  resolveRefine: ResolveRefineOnceFn | null;
  // Mirrors the variant changes of `compute` without rendering. A recipe with
  // no callbacks in its chain can still have it, because it can filter disabled
  // values that a later extend's callbacks would otherwise read. Missing when
  // the chain can't change variants, and in older Clava copies.
  resolveVariants?: ResolveRefineOnceFn;
  // Reference identity is used to detect mixed-factory `extend`. When a
  // recipe is extended by a parent from a different `create()` call, the
  // parent applies this transform to the extend's contribution before joining,
  // preserving each factory's transform boundary.
  transformClass: (className: string) => string;
  // Variant keys whose effective definition in this recipe's chain is a
  // function. An extending recipe that supplies a non-function variant for
  // the same key uses this to tell us to skip that key (matching the
  // type-level "function variant is replaced by anything in the child" rule).
  // Empty when no key in this chain is a function variant.
  functionVariantKeys: Set<string>;
  // Variant keys with computed defaults anywhere in this recipe's chain.
  // Child recipes use this to preserve inherited computed defaults through
  // `defaultValue` without preserving their own prior computed result.
  computedDefaultKeys: Set<string>;
  // Variant keys whose computed defaults run in this recipe's pruned chain.
  // Unlike `computedDefaultKeys`, a pruned shared ancestor doesn't add keys.
  // Older Clava copies don't expose it.
  activeComputedDefaultKeys?: Set<string>;
  // Variant keys that this recipe's chain disables entirely or partly. Older
  // Clava copies don't expose it or `isDisabledValue`.
  disabledKeys?: Set<string>;
  // Whether this recipe's chain removes the value for the key from the variants
  // it returns. A recipe that defines a value again stops its removal.
  isDisabledValue?: (key: string, value: unknown) => boolean;
}

const META_KEY = "__meta";

interface RecipeWithMeta {
  [META_KEY]?: RecipeMeta;
}

const EMPTY_DEFAULTS: Record<string, unknown> = {};

// Each recipe keeps at most this many results. A full cache starts over, so
// props that change on every call, such as a new class each time, cannot grow
// it without bound.
const MAX_CACHED_RESULTS = 500;

// Map keys treat `-0` and `0` as the same key, so a `-0` value uses this step.
const NEGATIVE_ZERO_STEP = Symbol("negative zero");

// The step that starts the path of a style object. A primitive style can't be
// a symbol, so its path can't take this step.
const STYLE_OBJECT_STEP = Symbol("style object");

/**
 * A node of a recipe's result cache. A cached call is a path from the root:
 * the index of each prop that the call passes, followed by its value. The node
 * at the end of the path holds the result.
 */
interface ResultCacheNode<T> {
  // The children of this node, by slot and then by value. The slot of the
  // next prop in a path is the number of props that the path skips between
  // this node and that prop, so a path pads at most one slot for each prop
  // that it skips. A hole or a slot past the end would read from the
  // prototype chain, so the array has no holes, and reads check its length.
  next: (Map<unknown, ResultCacheNode<T>> | undefined)[] | undefined;
  result: T | undefined;
  // A node that a prop step leads to keeps the node before it, and the index
  // and value of that prop, so a call that misses after it can get the props
  // that it read without reading them again. Other nodes keep `index` at -1.
  parent: ResultCacheNode<T> | undefined;
  index: number;
  value: unknown;
}

function createResultCacheNode<T>(): ResultCacheNode<T> {
  return {
    next: undefined,
    result: undefined,
    parent: undefined,
    index: -1,
    value: undefined,
  };
}

/**
 * Adds to `steps` the prop index and value of each prop step of the path that
 * ends at `node`, in path order.
 */
function pushResultCachePathSteps<T>(
  node: ResultCacheNode<T>,
  steps: unknown[],
) {
  const parent = node.parent;
  if (!parent) return;
  pushResultCachePathSteps(parent, steps);
  steps.push(node.index, node.value);
}

/**
 * Returns whether a prop value can be a step of a result cache path. Objects
 * and functions can't, because a caller can change them after the call and the
 * cache would keep them alive.
 */
function isCacheableValue(value: unknown) {
  const type = typeof value;
  if (type === "object") {
    return value === null;
  }
  return type !== "function" && type !== "symbol";
}

/**
 * Returns the children of `node` at `slot`, by value, or `undefined` when there
 * are none. When `create` is true, adds them when they are missing.
 */
function getResultCacheChildren<T>(
  node: ResultCacheNode<T> | undefined,
  slot: number,
  create: boolean,
) {
  if (!node) return;
  let next = node.next;
  let children = next && slot < next.length ? next[slot] : undefined;
  if (children || !create) {
    return children;
  }
  children = new Map<unknown, ResultCacheNode<T>>();
  if (!next) {
    next = [];
    node.next = next;
  }
  while (next.length < slot) {
    next.push(undefined);
  }
  next[slot] = children;
  return children;
}

/**
 * Returns the child for `step` in `children`, which `getResultCacheChildren`
 * returns, or `undefined` when there is none. When `create` is true, adds a
 * missing child.
 */
function followResultCacheStep<T>(
  children: Map<unknown, ResultCacheNode<T>> | undefined,
  step: unknown,
  create: boolean,
) {
  if (!children) return;
  const key = Object.is(step, -0) ? NEGATIVE_ZERO_STEP : step;
  let child = children.get(key);
  if (child || !create) {
    return child;
  }
  child = createResultCacheNode<T>();
  children.set(key, child);
  return child;
}

/**
 * Follows the result cache steps for the `style` prop, which comes last in a
 * path, from `children`, the children for its slot. A primitive style is one
 * step. A style object is a step for `STYLE_OBJECT_STEP`, and then two steps
 * for each entry, its name and value, in the same order as
 * `htmlObjStyleToStyleValue` reads them. Only entries follow that step, so they
 * all use slot 0. Returns `null` when the value can't be part of a path.
 */
function followResultCacheStyleSteps<T>(
  children: Map<unknown, ResultCacheNode<T>> | undefined,
  style: unknown,
  create: boolean,
) {
  if (typeof style !== "object" || style === null) {
    if (!isCacheableValue(style)) return null;
    return followResultCacheStep(children, style, create);
  }
  let styleNode = followResultCacheStep(children, STYLE_OBJECT_STEP, create);
  for (const name in style) {
    if (!hasOwn(style, name)) continue;
    const value = (style as Record<string, unknown>)[name];
    if (!isCacheableValue(value)) return null;
    const nameNode = followResultCacheStep(
      getResultCacheChildren(styleNode, 0, create),
      name,
      create,
    );
    styleNode = followResultCacheStep(
      getResultCacheChildren(nameNode, 0, create),
      value,
      create,
    );
  }
  return styleNode;
}

/**
 * Returns whether each value in `steps`, which holds a prop index before each
 * value, can be a step of a result cache path.
 */
function areCacheableResultSteps(steps: unknown[]) {
  for (let i = 1; i < steps.length; i += 2) {
    if (!isCacheableValue(steps[i])) return false;
  }
  return true;
}

// `Object.getOwnPropertyNames` costs more than a `hasOwn` check for each prop
// when an object has many keys, and much more when the object is in V8
// dictionary mode, such as an object that gets about 20 props in a loop.
// After a call that passes more own keys than `MAX_MASKED_OWN_KEYS`, a recipe
// checks the props of its next `HAS_OWN_CALLS_AFTER_MANY_KEYS` calls with
// `hasOwn`, and then reads the own keys again.
const MAX_MASKED_OWN_KEYS = 16;
const HAS_OWN_CALLS_AFTER_MANY_KEYS = 64;

// Prune shared recipes before compiling their parent's compute path. Keeping
// the first path preserves its overrides and factory transform boundaries.
function deduplicateExtensions(
  extensions: RecipeMeta[],
  seen = new Set<object>(),
): RecipeMeta[] {
  if (extensions.length === 0) {
    return extensions;
  }
  const result: RecipeMeta[] = [];
  let changed = false;
  for (const meta of extensions) {
    const identity = getOwn(meta, "identity") ?? meta;
    if (seen.has(identity)) {
      changed = true;
      continue;
    }
    seen.add(identity);
    // Older Clava copies expose the compute metadata but not their graph.
    // Keep their contribution intact instead of traversing hidden ancestors.
    const inheritedExtensions = getOwn(meta, "extends");
    const rebuild = getOwn(meta, "rebuild");
    if (!inheritedExtensions || !rebuild) {
      result.push(meta);
      continue;
    }
    const children = deduplicateExtensions(inheritedExtensions, seen);
    if (children === inheritedExtensions) {
      result.push(meta);
    } else {
      result.push(rebuild(children));
      changed = true;
    }
  }
  return changed ? result : extensions;
}

const MAX_REFINE_RUNS = 50;

function areVariantsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  // The first loop proves every own key of `a` is an own key of `b` with the
  // same value, so counting both sides is enough to prove the key sets match.
  // Counting keeps the total number of lookups the same as before the own-key
  // check was added to the first loop.
  let ownKeyDifference = 0;
  for (const key in a) {
    if (!hasOwn(a, key)) continue;
    if (!hasOwn(b, key)) return false;
    if (!Object.is(a[key], b[key])) return false;
    ownKeyDifference++;
  }
  for (const key in b) {
    if (!hasOwn(b, key)) continue;
    ownKeyDifference--;
  }
  return ownKeyDifference === 0;
}

// Variants that a `refine` callback assigned through `setVariants`. Two stages
// read them: computed defaults skip a key that was assigned this way, and
// `mergeProtectedIntoBase` folds them into the base each pass resolves from.
// The record is created on the first `setVariants` call, because most callbacks
// only read variants. The holder is shared so that a callback anywhere in the
// chain can report its assignment back to the resolution that owns the pass.
interface RefineProtection {
  variants: Record<string, unknown> | null;
}

function mergeProtectedIntoBase(
  baseResolved: Record<string, unknown>,
  protection: RefineProtection | null,
): Record<string, unknown> {
  const protectedVariants = protection?.variants;
  if (!protectedVariants) return baseResolved;
  return Object.assign({}, baseResolved, protectedVariants);
}

// A pass after the first one of a resolution loop. A computed default that
// writes a key that a later computed default computes again, such as a base that
// resets it to its static default, writes it to `chainValues` instead of the
// working variants. Only the later computed defaults for that key read it, so
// other callbacks keep the value that the previous pass settled on.
// See https://github.com/ariakit/clava/issues/613
interface RefinePass {
  // One frame for each recipe on the current extend path.
  frames: PendingFrame[];
  // Values for keys that a later computed default still computes. The working
  // variants hold `undefined` the same way as a missing key, so it marks a
  // cleared key here too.
  chainValues: Map<string, unknown> | null;
}

interface PendingFrame {
  // Keys that computed defaults compute after the current extend.
  keys: ReadonlySet<string> | null;
  // Whether the recipe removes a value after each extend. A computed default
  // below it writes such a value to the working variants, as before, so the
  // removal applies.
  isDisabled: ((key: string, value: unknown) => boolean) | null;
}

function isPendingKey(frames: PendingFrame[], key: string): boolean {
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]?.keys?.has(key)) return true;
  }
  return false;
}

function isDisabledOnPath(
  frames: PendingFrame[],
  key: string,
  value: unknown,
): boolean {
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]?.isDisabled?.(key, value)) return true;
  }
  return false;
}

// Chains that mix in recipes from an older Clava copy aren't supported. Their
// metadata lacks these keys, which then count as none instead of throwing.
const NO_KEYS: ReadonlySet<string> = new Set();

function getActiveComputedDefaultKeys(meta: RecipeMeta): ReadonlySet<string> {
  return getOwn(meta, "activeComputedDefaultKeys") ?? NO_KEYS;
}

// Returns a copy of `variants` where `key` holds `value`, or is missing when
// `value` is `undefined`.
function withVariant(
  variants: Record<string, unknown>,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const copy = Object.assign({}, variants);
  if (value === undefined) {
    delete copy[key];
  } else {
    copy[key] = value;
  }
  return copy;
}

export type {
  ClassPropValue,
  ClassValue,
  StyleValue,
  StyleClassProps,
  StyleClassValue,
  JSXProps,
  HTMLProps,
  HTMLObjProps,
  JSXCSSProperties,
  HTMLCSSProperties,
  ModalRecipe,
  Recipe,
  RecipeLike,
  RecipeProps,
  SplitPropsFunction,
};

/**
 * Extracts the variant props inferred for a Clava recipe. Use it to add a
 * recipe's variant props to framework component props.
 *
 * @example
 * ```ts
 * import { type VariantProps, cv } from "clava";
 * import type { ComponentProps } from "react";
 *
 * const button = cv({
 *   variants: {
 *     size: { sm: "button-sm", lg: "button-lg" },
 *     disabled: { true: "button-disabled", false: "" },
 *   },
 * });
 *
 * interface ButtonProps
 *   extends ComponentProps<"button">,
 *     VariantProps<typeof button> {}
 *
 * const props: ButtonProps = {
 *   size: "lg",
 *   disabled: true,
 * };
 * ```
 */
export type VariantProps<T extends Pick<AnyRecipe, "getVariants">> = ReturnType<
  T["getVariants"]
>;

/**
 * Combines variant props with a recipe prop named `recipe` by default. The
 * prop is optional when the selected recipe is assignable to the base type,
 * and required when the selected recipe adds variants. Pass a third type
 * argument to use another prop name.
 *
 * When `R` is a union of recipes, the variant props include only the
 * variants that every member defines.
 *
 * When inferring `R`, passing `undefined` or forwarding an optional recipe
 * can fail the recipe constraint. Resolve the optional value before passing
 * it, for example with `recipe: override ?? disclosure`.
 *
 * @example
 * ```ts
 * import { type RecipeLike, type VariantPropsWithRecipe, cv } from "clava";
 *
 * const disclosure = cv({ variants: { $open: "open" } });
 *
 * type DisclosureProps<
 *   R extends RecipeLike<typeof disclosure, R> = typeof disclosure,
 * > = VariantPropsWithRecipe<typeof disclosure, R>;
 *
 * type StyledDisclosureProps<
 *   R extends RecipeLike<typeof disclosure, R> = typeof disclosure,
 * > = VariantPropsWithRecipe<typeof disclosure, R, "styles">;
 * ```
 */
export type VariantPropsWithRecipe<
  Base extends Recipe<any, any, any>,
  R extends RecipeLike<Base, R>,
  Name extends string = "recipe",
> = VariantProps<R> &
  PartialVariantKeys<R> &
  ([R] extends [Base] ? { [Key in Name]?: R } : { [Key in Name]: R });

// Blocks variants that only some union members define, because the selected
// member may not process them. With no such keys, this is `unknown` so props
// keep their exact shape instead of gaining an empty `{}` intersection member.
type PartialVariantKeys<
  R extends Pick<AnyRecipe, "getVariants">,
  Key extends PropertyKey = Exclude<
    UnionKeys<VariantProps<R>>,
    keyof VariantProps<R>
  >,
> = [Key] extends [never] ? unknown : { [K in Key]?: never };

type UnionKeys<T> = T extends unknown ? keyof T : never;

// Variant props expose booleans, but variant object keys are always strings.
type VariantKey<T> = T extends boolean ? "true" | "false" : Extract<T, string>;

/**
 * Constrains a variant map to the same value keys as a variant on another
 * recipe. Boolean variants are represented with `"true"` and `"false"`
 * object keys.
 *
 * @example
 * ```ts
 * import { type Variant, cv } from "clava";
 *
 * const button = cv({
 *   variants: {
 *     size: { sm: "button-sm", lg: "button-lg" },
 *   },
 * });
 *
 * const icon = cv({
 *   extend: [button],
 *   variants: {
 *     size: {
 *       sm: "icon-sm",
 *       lg: "icon-lg",
 *     } satisfies Variant<typeof button, "size">,
 *   },
 * });
 * ```
 */
export type Variant<
  T extends Pick<AnyRecipe, "getVariants">,
  K extends keyof VariantProps<T>,
> = Record<
  VariantKey<NonNullable<VariantProps<T>[K]>>,
  ClassValue | StyleClassValue
>;

/**
 * The configuration object accepted by `cv()`. It defines base class/style
 * output, variants, default variants, recipe extensions, and refinement
 * logic.
 *
 * @example
 * ```ts
 * import { type CVConfig, cv } from "clava";
 *
 * const config: CVConfig<{
 *   tone: { info: string; danger: string };
 * }> = {
 *   variants: {
 *     tone: {
 *       info: "alert-info",
 *       danger: "alert-danger",
 *     },
 *   },
 *   defaultVariants: {
 *     tone: "info",
 *   },
 * };
 *
 * const alert = cv(config);
 * ```
 */
export interface CVConfig<V extends Variants = {}, E extends AnyRecipe[] = []> {
  extend?: E;
  class?: ClassValue;
  style?: StyleValue;
  variants?: ExtendableVariants<V, E>;
  defaultVariants?: DefaultVariants<MergeVariants<V, E>>;
  refine?: Refine<MergeVariants<V, E>>;
}

interface CreateParams {
  transformClass?: (className: string) => string;
  /**
   * Whether recipes add a `data-clava-debug` attribute that lists their
   * resolved variants. Defaults to `true` when `NODE_ENV` is
   * `"development"`. The attribute is never added in production.
   */
  debug?: boolean;
}

function identityClass(className: string) {
  return className;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value == null) return false;
  if (Array.isArray(value)) return false;
  return true;
}

/**
 * Converts any style input (string, JSX object, or HTML object) to a normalized
 * StyleValue.
 */
function normalizeStyle(style: unknown): StyleValue {
  if (typeof style === "string") {
    return htmlStyleToStyleValue(style);
  }
  if (typeof style === "object" && style != null) {
    return htmlObjStyleToStyleValue(style);
  }
  return {};
}

/**
 * Pre-extracts the class and (normalized) style from a variant value once at
 * recipe creation time. Returns `null` if the value contributes nothing.
 */
interface PrebuiltValue {
  class: ClassValue;
  style: StyleValue | null;
}

function extractClassAndStylePrebuilt(value: unknown): PrebuiltValue {
  if (!isRecordObject(value)) {
    return { class: value as ClassValue, style: null };
  }
  // A value that owns neither key contributes nothing, and a value that owns
  // one of them must not pick up the other from a polluted `Object.prototype`.
  // Checked inline rather than through `getOwn`: this runs for every variant
  // value at creation time, where the call is worth about 3% of `cv()`.
  const styleClassValue = value as StyleClassValue;
  const classValue = hasOwn(value, "class") ? styleClassValue.class : undefined;
  const styleValue = hasOwn(value, "style") ? styleClassValue.style : undefined;
  if (classValue === undefined && styleValue === undefined) {
    return { class: null, style: null };
  }
  const style = normalizeStyle(styleValue);
  return {
    class: classValue ?? null,
    style: Object.keys(style).length > 0 ? style : null,
  };
}

function getVariantValueKey(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

const EMPTY_KEYS: readonly string[] = [];

function isRecipeKeySource(source: unknown): source is KeySourceRecipe {
  if (!source) return false;
  if (typeof source !== "object" && typeof source !== "function") {
    return false;
  }
  const typed = source as Record<string, unknown>;
  if (typeof typed.getVariants !== "function") return false;
  if (!Array.isArray(typed.propKeys)) return false;
  return Array.isArray(typed.variantKeys);
}

/**
 * Splits props into multiple groups based on key sources. Only the first
 * recipe claims styling props (class/className/style). Subsequent recipes
 * only receive variant props. Arrays always receive their listed keys but don't
 * claim styling props.
 */
function splitPropsImpl(
  selfKeys: readonly string[],
  selfIsRecipe: boolean,
  props: Record<string, unknown>,
  sources: unknown[],
): Record<string, unknown>[] {
  const sourcesLength = sources.length;
  const results: Record<string, unknown>[] = [];
  let stylingClaimed = selfIsRecipe;
  // The recipe that claims styling props also receives an incoming debug
  // attribute, so it can append the value to its own. The rest props keep the
  // value too, so it still reaches the element through `.class()`.
  let stylingResult: Record<string, unknown> | null = null;

  const selfResult: Record<string, unknown> = {};
  const selfKeysLength = selfKeys.length;
  for (let i = 0; i < selfKeysLength; i++) {
    const key = selfKeys[i];
    if (key !== undefined && hasOwn(props, key)) {
      selfResult[key] = props[key];
    }
  }
  results.push(selfResult);
  if (selfIsRecipe) {
    stylingResult = selfResult;
  }

  // Track effective key arrays for the rest computation — for typical inputs
  // a linear scan beats building a Set up-front.
  const effectiveKeyArrays: Array<readonly string[]> = [selfKeys];

  for (let s = 0; s < sourcesLength; s++) {
    const source = sources[s];
    const sourceResult: Record<string, unknown> = {};
    let sourceIsRecipe = false;
    let effectiveKeys: readonly string[];
    if (Array.isArray(source)) {
      effectiveKeys = source;
    } else if (isRecipeKeySource(source)) {
      sourceIsRecipe = true;
      effectiveKeys = stylingClaimed ? source.variantKeys : source.propKeys;
    } else {
      effectiveKeys = EMPTY_KEYS;
    }

    const effectiveKeysLength = effectiveKeys.length;
    for (let i = 0; i < effectiveKeysLength; i++) {
      const key = effectiveKeys[i];
      if (key !== undefined && hasOwn(props, key)) {
        sourceResult[key] = props[key];
      }
    }
    results.push(sourceResult);
    effectiveKeyArrays.push(effectiveKeys);

    if (sourceIsRecipe && !stylingClaimed) {
      stylingClaimed = true;
      stylingResult = sourceResult;
    }
  }

  const rest: Record<string, unknown> = {};
  const propKeys = Object.keys(props);
  const propKeysLength = propKeys.length;
  const groupCount = sourcesLength + 1;
  outer: for (let i = 0; i < propKeysLength; i++) {
    const key = propKeys[i];
    if (key === undefined) continue;
    // Checked in this loop, which already visits every own enumerable key, so
    // that calls without the attribute don't pay for a separate `hasOwn`
    // lookup.
    if (key === DEBUG_ATTRIBUTE && stylingResult) {
      stylingResult[key] = props[key];
    }
    for (let g = 0; g < groupCount; g++) {
      const arr = effectiveKeyArrays[g];
      if (arr === undefined) continue;
      const arrLength = arr.length;
      for (let j = 0; j < arrLength; j++) {
        if (arr[j] === key) continue outer;
      }
    }
    rest[key] = props[key];
  }
  results.push(rest);

  return results;
}

/**
 * Splits props into multiple groups based on key sources. Each source gets its
 * own result object containing all its matching keys. The first recipe
 * source claims styling props (class/className/style). Subsequent recipes
 * only receive variant props. Arrays receive their listed keys but don't claim
 * styling props. The last element is always the "rest" containing keys not
 * claimed by any source.
 */
export const splitProps: SplitPropsFunction = ((
  props: Record<string, unknown>,
  source1: unknown,
  ...sources: unknown[]
) => {
  if (Array.isArray(source1)) {
    return splitPropsImpl(source1, false, props, sources);
  }
  if (isRecipeKeySource(source1)) {
    return splitPropsImpl(source1.propKeys, true, props, sources);
  }
  return splitPropsImpl(EMPTY_KEYS, false, props, sources);
}) as SplitPropsFunction;

/**
 * A pre-built variant. Maps variant value keys (or the literal "true"/"false"
 * strings for boolean variants) to PrebuiltValue. Includes a "shorthand"
 * fallback when the variant is a single class value (treated as `{ true: ... }`).
 */
interface PrebuiltVariant {
  // For object variants: map of value -> prebuilt class/style. A Map keeps the
  // lookup keyed by the caller's variant value out of reach of a polluted
  // `Object.prototype`.
  values: Map<string, PrebuiltValue> | null;
  // For shorthand variants: the value to use when selectedValue is true
  shorthand: PrebuiltValue | null;
  // Set of value keys that are disabled (value === null in the original variant
  // definition)
  disabledValues: Set<string> | null;
}

function buildPrebuiltVariant(variantDef: unknown): PrebuiltVariant {
  if (!isRecordObject(variantDef)) {
    return {
      values: null,
      shorthand: extractClassAndStylePrebuilt(variantDef),
      disabledValues: null,
    };
  }
  const values = new Map<string, PrebuiltValue>();
  let disabledValues: Set<string> | null = null;
  for (const key in variantDef) {
    if (!hasOwn(variantDef, key)) continue;
    const value = variantDef[key];
    if (value === null) {
      if (!disabledValues) {
        disabledValues = new Set<string>();
      }
      disabledValues.add(key);
      continue;
    }
    values.set(key, extractClassAndStylePrebuilt(value));
  }
  return {
    values,
    shorthand: null,
    disabledValues,
  };
}

/**
 * Creates the cv and cx functions.
 */
export function create(params: CreateParams = {}) {
  // Destructuring would read an inherited `transformClass`, which a polluted
  // `Object.prototype` could use to rewrite every class string this factory
  // produces, including those of the package-level `cv`.
  const transformClass = getOwn(params, "transformClass") ?? identityClass;
  // The production check stays here, so bundlers can fold `debug` to `false`
  // and remove the debug code from production bundles.
  const debug =
    process.env.NODE_ENV !== "production" &&
    isDebugEnabled(getOwn(params, "debug"));

  // The root `cx` type lets consumers emit `typeof cx` for an exported result.
  // Otherwise, emit must name clsx's `ClassValue`, which pnpm installs hide.
  const transformedCx: typeof cx = (...classes) => {
    return transformClass(clsx(classes));
  };

  const buildRecipe = <
    V extends Variants = {},
    const E extends AnyRecipe[] = [],
  >(
    config: CVConfig<V, E> = {},
  ): { recipe: Recipe<V, E>; meta: RecipeMeta } => {
    type MergedVariants = MergeVariants<V, E>;

    // Compile caller-owned configuration once. Rebuilding a pruned branch
    // reuses these values, including references that rendering already retains.
    const extend = getOwn(config, "extend");
    const variants = getOwn(config, "variants");
    const refine = getOwn(config, "refine");
    const baseStyle = getOwn(config, "style");
    const hasBaseStyle = !!baseStyle;
    const baseClassValue = getOwn(config, "class");
    const variantKeySet = new Set<string>();
    const inheritedComputedDefaultKeys = new Set<string>();
    const originalExtMetas: RecipeMeta[] = [];
    if (extend) {
      for (const ext of extend) {
        const extKeys = ext.variantKeys as readonly string[];
        for (let i = 0; i < extKeys.length; i++) {
          const key = extKeys[i];
          if (key === undefined) continue;
          variantKeySet.add(key);
        }
        const meta = (ext as AnyRecipe & RecipeWithMeta)[META_KEY];
        if (!meta) continue;
        originalExtMetas.push(meta);
        // A later branch can read a computed default contributed by the first
        // path, even when that shared ancestor is pruned from this branch.
        for (const key of meta.computedDefaultKeys) {
          inheritedComputedDefaultKeys.add(key);
        }
      }
    }
    const initialExtensions =
      originalExtMetas.length > 1
        ? deduplicateExtensions(originalExtMetas)
        : originalExtMetas;

    // Keep own default operations separate from inherited values. An explicit
    // undefined must still clear a default when the retained extensions change.
    const ownStaticDefaults: Record<string, unknown> = {};
    const disabledVariantKeys = new Set<string>();
    let disabledValuesBuilder: Record<string, Set<string>> | null = null;
    const variantEntryNames: string[] = [];
    const variantEntryDefs: PrebuiltVariant[] = [];
    const functionVariantNames: string[] = [];
    const functionVariantFns: Array<(value: unknown) => unknown> = [];
    // Own variant definitions by name. `null` stands for a function variant.
    const ownVariantDefs = new Map<string, PrebuiltVariant | null>();
    if (variants) {
      for (const name in variants) {
        if (!hasOwn(variants, name)) continue;
        const variant = (variants as Record<string, unknown>)[name];
        if (variant === null) {
          variantKeySet.delete(name);
          disabledVariantKeys.add(name);
          continue;
        }
        variantKeySet.add(name);
        if (typeof variant === "function") {
          functionVariantNames.push(name);
          functionVariantFns.push(variant as (value: unknown) => unknown);
          ownVariantDefs.set(name, null);
          continue;
        }
        const prebuiltVariant = buildPrebuiltVariant(variant);
        ownVariantDefs.set(name, prebuiltVariant);
        variantEntryNames.push(name);
        variantEntryDefs.push(prebuiltVariant);
        if (prebuiltVariant.disabledValues) {
          disabledValuesBuilder ??= {};
          disabledValuesBuilder[name] = prebuiltVariant.disabledValues;
        }
        // Capture this decision before pruning can remove an inherited default.
        if (
          prebuiltVariant.values?.has("false") &&
          !initialExtensions.some((meta) => hasOwn(meta.staticDefaults, name))
        ) {
          ownStaticDefaults[name] = false;
        }
      }
    }
    const definesOwnValue = (key: string, value: unknown): boolean => {
      const variant = ownVariantDefs.get(key);
      if (variant === undefined) return false;
      if (variant === null) return true;
      if (!variant.values) return typeof value === "boolean";
      // `false` is a valid value for a variant that only defines `true`.
      if (value === false && variant.values.has("true")) return true;
      const valueKey = getVariantValueKey(value);
      return valueKey != null && variant.values.has(valueKey);
    };

    const variantKeys = Array.from(variantKeySet);
    const variantKeysLength = variantKeys.length;
    const variantEntryCount = variantEntryNames.length;
    const functionVariantCount = functionVariantNames.length;
    const hasDisabledVariantKeys = disabledVariantKeys.size > 0;
    const disabledVariantValues = disabledValuesBuilder;
    const hasAnyDisabled =
      hasDisabledVariantKeys || disabledVariantValues !== null;
    const inputPropsKeys = ["class", "className", "style", ...variantKeys];

    const computedDefaultNames: string[] = [];
    const computedDefaultFns: ComputedDefaultVariantFn[] = [];
    const defaultVariants = getOwn(config, "defaultVariants") as
      | Record<string, unknown>
      | undefined;
    if (defaultVariants) {
      for (const name in defaultVariants) {
        if (!hasOwn(defaultVariants, name)) continue;
        const value = defaultVariants[name];
        if (typeof value === "function") {
          computedDefaultNames.push(name);
          computedDefaultFns.push(value as ComputedDefaultVariantFn);
        } else {
          ownStaticDefaults[name] = value;
        }
      }
    }
    const computedDefaultCount = computedDefaultNames.length;
    const baseClass = clsx(baseClassValue as ClsxClassValue);
    const identity = {};
    const canTriggerRefineWarning =
      !!refine ||
      computedDefaultCount > 0 ||
      initialExtensions.some((meta) => meta.resolveRefine);
    const creationFrame =
      canTriggerRefineWarning && process.env.NODE_ENV !== "production"
        ? captureCreationFrame(cv)
        : undefined;

    // Only extension-dependent state is rebuilt. Own tables, callbacks,
    // inheritance visibility, and the creation frame stay shared and unchanged.
    const build = (
      extMetas: RecipeMeta[],
    ): {
      recipe: Recipe<V, E>;
      meta: RecipeMeta;
    } => {
      const hasExtend = extMetas.length > 0;
      const extCount = extMetas.length;
      const staticDefaults: Record<string, unknown> = {};
      const extBaseClassesArr: string[] = [];
      const extIsolated: boolean[] = [];
      let hasIsolatedExt = false;
      for (const meta of extMetas) {
        Object.assign(staticDefaults, meta.staticDefaults);
        const isolated = meta.transformClass !== transformClass;
        extIsolated.push(isolated);
        if (isolated) {
          hasIsolatedExt = true;
          extBaseClassesArr.push(meta.transformClass(meta.baseClass));
        } else {
          extBaseClassesArr.push(meta.baseClass);
        }
      }
      for (const name in ownStaticDefaults) {
        if (!hasOwn(ownStaticDefaults, name)) continue;
        const value = ownStaticDefaults[name];
        if (value === undefined) {
          delete staticDefaults[name];
        } else {
          staticDefaults[name] = value;
        }
      }
      if (hasAnyDisabled) {
        for (const key in staticDefaults) {
          if (!hasOwn(staticDefaults, key)) continue;
          if (disabledVariantKeys.has(key)) {
            delete staticDefaults[key];
            continue;
          }
          if (disabledVariantValues) {
            const valueKey = getVariantValueKey(staticDefaults[key]);
            if (
              valueKey != null &&
              getOwn(disabledVariantValues, key)?.has(valueKey)
            ) {
              delete staticDefaults[key];
            }
          }
        }
      }

      // Count only extends with computed default or refine work in their chain.
      // Those are the recipes that can change resolved variants across
      // fixed-point iterations.
      let extMetasWithRefineCount = 0;
      for (let i = 0; i < extCount; i++) {
        if (extMetas[i].resolveRefine) {
          extMetasWithRefineCount += 1;
        }
      }

      // The extends that can change variants for `getVariants`. Built once so
      // that each pass skips the others without reading their metadata.
      const extResolvers = extMetas.map(
        (meta) => getOwn(meta, "resolveVariants") ?? meta.resolveRefine,
      );
      const canResolveVariants =
        (hasExtend && hasAnyDisabled) ||
        !!refine ||
        computedDefaultCount > 0 ||
        extResolvers.some(Boolean);

      // Only a `refine` callback protects variants, through `setVariants`. This
      // over-approximates: `extMetasWithRefineCount` also counts extends that
      // only have computed defaults. Tightening it would mean tracking `refine`
      // separately in `RecipeMeta` to save one allocation. The record inside
      // the holder is created only when a callback assigns something.
      const canProtectVariants = !!refine || extMetasWithRefineCount > 0;

      // `userVariantProps` tells computed defaults which variants the user set
      // explicitly, and `runComputedDefaults` is its only reader anywhere in the
      // chain: a `refine` callback never receives it. `computedDefaultKeys` is
      // transitive, so an empty inherited set proves no extend runs computed
      // defaults either, and nothing reads the record. The record is then the
      // caller's own props object, which no stage may write to.
      const needsUserVariantProps =
        computedDefaultCount > 0 || inheritedComputedDefaultKeys.size > 0;

      // Function variant keys inherited from extends, filtered through this
      // recipe's own variants: a static (object/shorthand) variant in this
      // recipe replaces an inherited function variant for the same key.
      // The closure is exposed on `RecipeMeta` so any further extending
      // recipe can detect "ancestor's effective variant for K is a function"
      // and skip it when overriding K with a non-function.
      const functionVariantKeys = new Set<string>();
      for (let i = 0; i < extCount; i++) {
        const fnKeys = extMetas[i].functionVariantKeys;
        for (const k of fnKeys) {
          if (disabledVariantKeys.has(k)) continue;
          functionVariantKeys.add(k);
        }
      }
      for (let i = 0; i < functionVariantCount; i++) {
        functionVariantKeys.add(functionVariantNames[i]);
      }
      for (let i = 0; i < variantEntryCount; i++) {
        // A static variant in this recipe replaces an inherited function
        // variant for the same key; from this recipe onward, the key is no
        // longer a function variant.
        functionVariantKeys.delete(variantEntryNames[i]);
      }

      const computedDefaultKeys = new Set(inheritedComputedDefaultKeys);
      for (let i = 0; i < computedDefaultCount; i++) {
        computedDefaultKeys.add(computedDefaultNames[i]);
      }

      // Pre-compute static skip key/value sets to pass to extends. These never
      // change across calls — when caller passes no skip sets, we reuse the same
      // object and avoid Set allocation.
      let staticExtSkipKeys: Set<string> | null = null;
      if (hasDisabledVariantKeys || functionVariantCount > 0) {
        staticExtSkipKeys = new Set<string>();
        for (const k of disabledVariantKeys) {
          staticExtSkipKeys.add(k);
        }
        for (let i = 0; i < functionVariantCount; i++) {
          staticExtSkipKeys.add(functionVariantNames[i]);
        }
      }

      // A static variant in this recipe replaces an inherited function
      // variant, so the ancestor must skip that key.
      if (variantEntryCount > 0 && extCount > 0) {
        for (let i = 0; i < variantEntryCount; i++) {
          const name = variantEntryNames[i];
          for (let j = 0; j < extCount; j++) {
            if (extMetas[j].functionVariantKeys.has(name)) {
              staticExtSkipKeys ??= new Set<string>();
              staticExtSkipKeys.add(name);
              break;
            }
          }
        }
      }
      // Skip values are passed directly to extends. We can reuse the same object
      // when no caller-provided values need merging.
      const staticExtSkipValues = disabledVariantValues;

      // Callers use this only when disabled keys or values exist.
      function filterDisabledInto(
        input: Record<string, unknown>,
        out: Record<string, unknown>,
      ): void {
        for (const key in input) {
          if (!hasOwn(input, key)) continue;
          if (disabledVariantKeys.has(key)) continue;
          const value = input[key];
          if (disabledVariantValues) {
            const valueKey = getVariantValueKey(value);
            if (
              valueKey != null &&
              getOwn(disabledVariantValues, key)?.has(valueKey)
            ) {
              continue;
            }
          }
          out[key] = value;
        }
      }

      const isOwnDisabledValue = (key: string, value: unknown): boolean => {
        if (disabledVariantKeys.has(key)) {
          return true;
        }
        if (disabledVariantValues) {
          const valueKey = getVariantValueKey(value);
          if (
            valueKey != null &&
            getOwn(disabledVariantValues, key)?.has(valueKey)
          ) {
            return true;
          }
        }
        return false;
      };

      const isDisabledValue = (key: string, value: unknown): boolean => {
        if (isOwnDisabledValue(key, value)) return true;
        if (definesOwnValue(key, value)) return false;
        return extMetas.some((meta) =>
          getOwn(meta, "isDisabledValue")?.(key, value),
        );
      };

      const disabledKeys = new Set(disabledVariantKeys);
      for (const key in disabledVariantValues) {
        if (!hasOwn(disabledVariantValues, key)) continue;
        disabledKeys.add(key);
      }
      // Own keys that an extend may disable, so an extend that doesn't disable
      // anything this recipe defines adds no work to each compute pass.
      const restorableKeys: string[] = [];
      for (const meta of extMetas) {
        const extDisabledKeys = getOwn(meta, "disabledKeys");
        if (!extDisabledKeys) continue;
        for (const key of extDisabledKeys) {
          disabledKeys.add(key);
          if (ownVariantDefs.has(key) && !restorableKeys.includes(key)) {
            restorableKeys.push(key);
          }
        }
      }

      // An extend removes the values that its chain disables, but this recipe
      // defines some of them again. Its value comes back after the extend runs,
      // so the extend's own callbacks still read the variants that it declares.
      const restoreOwnValues = (
        before: Record<string, unknown>,
        after: Record<string, unknown>,
        extMeta: RecipeMeta,
        fallback: Record<string, unknown>,
        protection: RefineProtection | null | undefined,
      ): Record<string, unknown> => {
        let restored = after;
        for (const key of restorableKeys) {
          const value = getOwn(before, key);
          if (value === undefined) continue;
          if (!definesOwnValue(key, value)) continue;
          if (!getOwn(extMeta, "isDisabledValue")?.(key, value)) continue;
          const current = getOwn(after, key);
          // A disabling recipe without extends removes nothing.
          if (Object.is(current, value)) continue;
          // A different protected value comes from a callback, even a clear.
          const protectedVariants = protection?.variants;
          if (
            protectedVariants &&
            hasOwn(protectedVariants, key) &&
            !Object.is(protectedVariants[key], value)
          ) {
            continue;
          }
          // The extend replaces a disabled value with the fallback. Any other
          // value comes from its callbacks.
          if (
            current !== undefined &&
            !Object.is(current, getOwn(fallback, key))
          ) {
            continue;
          }
          if (restored === after) {
            restored = Object.assign({}, after);
          }
          restored[key] = value;
        }
        return restored;
      };

      // The frame for each extend lists the keys that computed defaults
      // compute after it runs: those of later extends and this recipe's own.
      const extPendingFrames: Array<PendingFrame | null> = [];
      const laterComputedDefaultKeys = new Set(computedDefaultNames);
      for (let i = extCount - 1; i >= 0; i--) {
        const keys =
          laterComputedDefaultKeys.size > 0
            ? new Set(laterComputedDefaultKeys)
            : null;
        extPendingFrames.unshift(
          keys || hasAnyDisabled
            ? { keys, isDisabled: hasAnyDisabled ? isOwnDisabledValue : null }
            : null,
        );
        for (const key of getActiveComputedDefaultKeys(extMetas[i])) {
          laterComputedDefaultKeys.add(key);
        }
      }
      const activeComputedDefaultKeys = laterComputedDefaultKeys;

      const filterOwnDisabledVariants = (
        input: Record<string, unknown>,
        fallback: Record<string, unknown>,
      ): Record<string, unknown> => {
        if (!hasAnyDisabled) {
          return input;
        }

        let hasOwnDisabledValue = false;
        for (const key in input) {
          if (!hasOwn(input, key)) continue;
          const value = input[key];
          if (isOwnDisabledValue(key, value)) {
            hasOwnDisabledValue = true;
            break;
          }
        }
        if (!hasOwnDisabledValue) {
          return input;
        }

        const filtered: Record<string, unknown> = {};
        for (const key in input) {
          if (!hasOwn(input, key)) continue;
          const value = input[key];
          if (!isOwnDisabledValue(key, value)) {
            filtered[key] = value;
            continue;
          }
          const fallbackValue = getOwn(fallback, key);
          if (
            fallbackValue !== undefined &&
            !isOwnDisabledValue(key, fallbackValue)
          ) {
            filtered[key] = fallbackValue;
          }
        }

        return filtered;
      };

      // Applies `filterOwnDisabledVariants` to the values that computed defaults
      // keep out of the working variants, so later ones read the same value.
      const filterOwnDisabledChainValues = (
        chainValues: Map<string, unknown>,
        fallback: Record<string, unknown>,
      ): void => {
        if (!hasAnyDisabled) return;
        for (const [key, value] of chainValues) {
          if (!isOwnDisabledValue(key, value)) continue;
          const fallbackValue = getOwn(fallback, key);
          chainValues.set(
            key,
            fallbackValue !== undefined &&
              !isOwnDisabledValue(key, fallbackValue)
              ? fallbackValue
              : undefined,
          );
        }
      };

      // Hot path: resolve variants by merging static defaults + extends'
      // static defaults + user-provided props.
      function resolveVariantsHot(
        propsVariants: Record<string, unknown>,
      ): Record<string, unknown> {
        // Start with static defaults
        const defaults = Object.assign({}, staticDefaults);

        // Apply propsVariants on top (filter undefined).
        for (let i = 0; i < variantKeysLength; i++) {
          const k = variantKeys[i];
          if (!hasOwn(propsVariants, k)) continue;
          const v = propsVariants[k];
          if (v === undefined) continue;
          defaults[k] = v;
        }

        if (!hasAnyDisabled) {
          return defaults;
        }

        // Filter disabled
        const result: Record<string, unknown> = {};
        filterDisabledInto(defaults, result);
        return result;
      }

      const runComputedDefaults = (
        resolved: Record<string, unknown>,
        defaultResolved: Record<string, unknown>,
        userVariantProps: Record<string, unknown>,
        filterOwnVariants: boolean,
        protection: RefineProtection | null | undefined,
        pass: RefinePass | null | undefined,
      ): Record<string, unknown> => {
        const protectedVariants = protection?.variants;
        let ownVariants = filterOwnVariants ? null : resolved;
        const getOwnVariants = (): Record<string, unknown> => {
          if (ownVariants) {
            return ownVariants;
          }
          const filteredVariants: Record<string, unknown> = {};
          for (let i = 0; i < variantKeysLength; i++) {
            const key = variantKeys[i];
            if (hasOwn(resolved, key)) {
              filteredVariants[key] = resolved[key];
            }
          }
          ownVariants = filteredVariants;
          return filteredVariants;
        };

        let updatedVariants: Record<string, unknown> | null = null;
        const ensureUpdated = (): Record<string, unknown> => {
          if (updatedVariants) {
            return updatedVariants;
          }
          const updated = Object.assign({}, resolved);
          updatedVariants = updated;
          return updated;
        };

        for (let i = 0; i < computedDefaultCount; i++) {
          const key = computedDefaultNames[i];
          if (hasOwn(userVariantProps, key)) {
            if (userVariantProps[key] !== undefined) continue;
          }
          if (protectedVariants && hasOwn(protectedVariants, key)) continue;

          const variantSnapshot = getOwnVariants();
          const currentValue = getOwn(variantSnapshot, key);
          // An earlier computed default may have kept its value for this key
          // out of the working variants. This one still reads that value as the
          // one it replaces, through `defaultValue` and through its own key.
          const chainValues = pass?.chainValues;
          const latestValue =
            chainValues && chainValues.has(key)
              ? chainValues.get(key)
              : currentValue;
          const defaultValue = inheritedComputedDefaultKeys.has(key)
            ? latestValue
            : getOwn(defaultResolved, key);
          let value = computedDefaultFns[i](
            defaultValue,
            Object.is(latestValue, currentValue)
              ? variantSnapshot
              : withVariant(variantSnapshot, key, latestValue),
          );
          if (hasAnyDisabled && isOwnDisabledValue(key, value)) {
            // The latest value stays, as if this computed default didn't run.
            // When no later one computes the key, it becomes the final value.
            if (Object.is(latestValue, currentValue)) continue;
            if (pass && isPendingKey(pass.frames, key)) continue;
            value = latestValue;
          } else if (pass) {
            if (Object.is(value, currentValue)) {
              chainValues?.delete(key);
              continue;
            }
            if (
              isPendingKey(pass.frames, key) &&
              !isDisabledOnPath(pass.frames, key, value)
            ) {
              pass.chainValues ??= new Map();
              pass.chainValues.set(key, value);
              continue;
            }
          }
          // The working variants receive this value, so a value that an
          // earlier computed default kept out of them no longer applies.
          chainValues?.delete(key);

          if (value === undefined) {
            if (!hasOwn(variantSnapshot, key)) continue;
            delete ensureUpdated()[key];
            continue;
          }
          if (Object.is(currentValue, value)) continue;
          ensureUpdated()[key] = value;
        }

        return updatedVariants ?? resolved;
      };

      const runRefineContext = (
        resolved: Record<string, unknown>,
        filterOwnVariants: boolean,
        collectOutput: boolean,
        applyVariantUpdates: boolean,
        protection: RefineProtection | null | undefined,
      ): {
        workingResolved: Record<string, unknown>;
        classes: ClassValue[] | null;
        style: StyleValue | null;
      } => {
        let workingResolved = resolved;
        let cClasses: ClassValue[] | null = null;
        let cStyle: StyleValue | null = null;

        if (refine) {
          let ownVariants = resolved;
          if (filterOwnVariants) {
            // When this recipe is being extended, `resolved` is the parent's
            // workingResolved (a superset of our variant keys). Filter to our own
            // keys for `ctx.variants` so the user's `refine` callback sees the
            // shape declared by `VariantValues<V>` and not foreign parent keys.
            const filteredVariants: Record<string, unknown> = {};
            for (let i = 0; i < variantKeysLength; i++) {
              const k = variantKeys[i];
              if (hasOwn(resolved, k)) {
                filteredVariants[k] = resolved[k];
              }
            }
            ownVariants = filteredVariants;
          }
          // `assignedVariants`, `localCClasses` and `localCStyle` are created on
          // first use, so a callback that only inspects `variants` allocates
          // none of them. The `setVariants` bookkeeping is inlined for the same
          // reason: helper closures would be allocated on every call, including
          // the calls that never assign anything.
          // `assignedVariants` holds only the changed keys, because copying all
          // of `ownVariants` into it would repeat values `workingResolved` has.
          let assignedVariants: Record<string, unknown> | null = null;
          let localCClasses: ClassValue[] | null = null;
          let localCStyle: StyleValue | null = null;
          const ctx = {
            variants: ownVariants as VariantValues<Record<string, unknown>>,
            setVariants: (
              newVariants: VariantValues<Record<string, unknown>>,
            ) => {
              if (!applyVariantUpdates) {
                return;
              }
              for (const key in newVariants) {
                if (!hasOwn(newVariants, key)) continue;
                // `disabledVariantKeys` is empty unless this recipe disables a
                // variant, so the lookup replaces a `hasAnyDisabled` branch. The
                // key is checked before the value is read, because reading it can
                // run a caller-defined accessor.
                if (disabledVariantKeys.has(key)) continue;
                const value = (newVariants as Record<string, unknown>)[key];
                if (disabledVariantValues) {
                  const valueKey = getVariantValueKey(value);
                  if (
                    valueKey != null &&
                    getOwn(disabledVariantValues, key)?.has(valueKey)
                  ) {
                    continue;
                  }
                }
                if (protection) {
                  const protectedVariants = (protection.variants ??= {});
                  protectedVariants[key] = value;
                }
                // The record holds only assigned keys, so both halves matter: a
                // key it owns can hold a clear that `??` on the value would
                // discard, and a key it does not own must fall back to
                // `ownVariants`, or a clear compares against `undefined`.
                const current =
                  assignedVariants && hasOwn(assignedVariants, key)
                    ? assignedVariants[key]
                    : getOwn(ownVariants, key);
                if (Object.is(current, value)) {
                  continue;
                }
                assignedVariants ??= {};
                assignedVariants[key] = value;
              }
            },
            addClass: (className: ClassValue) => {
              if (!collectOutput) return;
              localCClasses ??= [];
              localCClasses.push(className);
            },
            addStyle: (newStyle: StyleValue) => {
              if (!collectOutput) return;
              localCStyle ??= {};
              Object.assign(localCStyle, newStyle);
            },
          };
          const result = refine(ctx);
          if (collectOutput && result != null) {
            const r = extractClassAndStylePrebuilt(result);
            if (r.class != null) {
              localCClasses ??= [];
              localCClasses.push(r.class);
            }
            if (r.style) {
              localCStyle ??= {};
              Object.assign(localCStyle, r.style);
            }
          }
          cClasses = localCClasses;
          cStyle = localCStyle;
          if (assignedVariants) {
            // No disabled filtering here: `setVariants` drops a disabled key or
            // value before it records one, so every assigned key already passed
            // the same two checks.
            workingResolved = Object.assign(
              {},
              workingResolved,
              assignedVariants,
            );
          }
        }

        return {
          workingResolved,
          classes: cClasses,
          style: cStyle,
        };
      };

      // Core compute path. Called both for top-level rendering (via
      // `computeResult`) and recursively when this recipe is used as an
      // `extend` target by another recipe. Pushes variant classes (excluding
      // base class) into `classesOut` and merges styles into `styleOut`.
      const computeOnce: ComputeOnceFn = (
        resolved,
        userVariantProps,
        skipKeys,
        skipValues,
        classesOut,
        styleOut,
        protection,
        defaultResolved = resolved,
        renderOnly = false,
        pass,
      ) => {
        let workingResolved = resolved;
        let cClasses: ClassValue[] | null = null;
        let cStyle: StyleValue | null = null;

        // Run extends' contributions first (their full classes + styles) so our
        // own base style and variants apply on top, matching the original
        // ext1 → ext2 → … → current ordering.
        if (hasExtend) {
          // Build skip sets to pass to extends. Reuse precomputed values when no
          // caller-provided sets need merging.
          let extSkipKeys: Set<string> | null;
          if (skipKeys === null) {
            extSkipKeys = staticExtSkipKeys;
          } else if (staticExtSkipKeys === null) {
            extSkipKeys = skipKeys;
          } else {
            extSkipKeys = new Set(skipKeys);
            for (const k of staticExtSkipKeys) {
              extSkipKeys.add(k);
            }
          }

          let extSkipVals: Record<string, Set<string>> | null;
          if (skipValues === null) {
            extSkipVals = staticExtSkipValues;
          } else if (staticExtSkipValues === null) {
            extSkipVals = skipValues;
          } else {
            extSkipVals = {};
            for (const k in skipValues) {
              if (!hasOwn(skipValues, k)) continue;
              extSkipVals[k] = skipValues[k];
            }
            for (const k in staticExtSkipValues) {
              if (!hasOwn(staticExtSkipValues, k)) continue;
              const values = staticExtSkipValues[k];
              const existing = getOwn(extSkipVals, k);
              if (existing) {
                const merged = new Set<string>(existing);
                for (const v of values) {
                  merged.add(v);
                }
                extSkipVals[k] = merged;
              } else {
                extSkipVals[k] = values;
              }
            }
          }

          for (let i = 0; i < extCount; i++) {
            const pendingFrame = pass ? extPendingFrames[i] : null;
            if (pass && pendingFrame) {
              pass.frames.push(pendingFrame);
            }
            const beforeExtend = workingResolved;
            if (hasIsolatedExt && extIsolated[i]) {
              // Isolated extend (different factory): gather its variant classes
              // into a scratch array, then push the joined string after applying
              // its own transformClass. Our outer transform applies on top.
              const extClasses: ClsxClassValue[] = [];
              workingResolved = extMetas[i].compute(
                workingResolved,
                userVariantProps,
                extSkipKeys,
                extSkipVals,
                extClasses,
                styleOut,
                protection,
                defaultResolved,
                renderOnly,
                pass,
              );
              if (extClasses.length > 0) {
                const joined = clsx(extClasses);
                if (joined.length > 0) {
                  classesOut.push(extMetas[i].transformClass(joined));
                }
              }
            } else {
              workingResolved = extMetas[i].compute(
                workingResolved,
                userVariantProps,
                extSkipKeys,
                extSkipVals,
                classesOut,
                styleOut,
                protection,
                defaultResolved,
                renderOnly,
                pass,
              );
            }
            if (pass && pendingFrame) {
              pass.frames.pop();
            }
            if (restorableKeys.length > 0) {
              workingResolved = restoreOwnValues(
                beforeExtend,
                workingResolved,
                extMetas[i],
                defaultResolved,
                protection,
              );
            }
            workingResolved = filterOwnDisabledVariants(
              workingResolved,
              defaultResolved,
            );
            if (pass?.chainValues) {
              filterOwnDisabledChainValues(pass.chainValues, defaultResolved);
            }
          }
        }

        // Run own computed defaults after extended recipes so defaults resolve
        // from base to child. They still run before this recipe's `refine`.
        if (!renderOnly && computedDefaultCount > 0) {
          workingResolved = runComputedDefaults(
            workingResolved,
            defaultResolved,
            userVariantProps,
            true,
            protection,
            pass,
          );
        }

        // Run own `refine` (if any). May modify resolved variants and emit
        // classes and styles that are applied after this recipe's variants.
        if (refine) {
          const refineResult = runRefineContext(
            workingResolved,
            true,
            true,
            !renderOnly,
            protection,
          );
          workingResolved = refineResult.workingResolved;
          cClasses = refineResult.classes;
          cStyle = refineResult.style;
        }

        // Apply own base style (after extends' styles, matching original order).
        if (hasBaseStyle) {
          Object.assign(styleOut, baseStyle);
        }

        // Apply own variants. Skip keys/values come from caller (e.g., parent
        // wants its own function variant to override this variant).
        // `variantEntryNames` already excludes disabled keys (those with `null`
        // value in config) and function variants, so we don't re-check
        // `disabledVariantKeys` here.
        const ownSkipKeys = skipKeys;
        const ownSkipValues = skipValues;
        for (let i = 0; i < variantEntryCount; i++) {
          const variantName = variantEntryNames[i];
          if (ownSkipKeys && ownSkipKeys.has(variantName)) continue;
          // Read first: an inherited value that could change the output is
          // never `undefined`, so the own-property check only runs for the
          // variants that carry a value.
          const selectedValue = workingResolved[variantName];
          if (selectedValue === undefined) continue;
          if (!hasOwn(workingResolved, variantName)) continue;
          const selectedKey = getVariantValueKey(selectedValue);
          const variant = variantEntryDefs[i];
          if (
            variant.disabledValues &&
            selectedKey != null &&
            variant.disabledValues.has(selectedKey)
          ) {
            continue;
          }
          if (
            ownSkipValues &&
            selectedKey != null &&
            getOwn(ownSkipValues, variantName)?.has(selectedKey)
          ) {
            continue;
          }

          let value: PrebuiltValue | null | undefined;
          if (variant.values) {
            if (selectedKey == null) continue;
            value = variant.values.get(selectedKey);
          } else if (selectedValue === true) {
            value = variant.shorthand;
          }
          if (!value) continue;
          if (value.class != null) {
            classesOut.push(value.class);
          }
          if (value.style) {
            Object.assign(styleOut, value.style);
          }
        }

        // Apply function variants — entries in `variants` whose value is a
        // function. They run after static variants and override any same-key
        // inherited variant via `staticExtSkipKeys`.
        for (let i = 0; i < functionVariantCount; i++) {
          const variantName = functionVariantNames[i];
          if (ownSkipKeys && ownSkipKeys.has(variantName)) continue;
          const selectedValue = workingResolved[variantName];
          if (selectedValue === undefined) continue;
          if (!hasOwn(workingResolved, variantName)) continue;
          const selectedKey = getVariantValueKey(selectedValue);
          if (
            ownSkipValues &&
            selectedKey != null &&
            getOwn(ownSkipValues, variantName)?.has(selectedKey)
          ) {
            continue;
          }
          const fn = functionVariantFns[i];
          const computedResult = fn(selectedValue);
          if (computedResult == null) continue;
          const r = extractClassAndStylePrebuilt(computedResult);
          if (r.class != null) {
            classesOut.push(r.class);
          }
          if (r.style) {
            Object.assign(styleOut, r.style);
          }
        }

        // Apply `refine` results — must come after own variants (static and
        // function).
        if (cClasses) {
          for (let i = 0; i < cClasses.length; i++) {
            classesOut.push(cClasses[i] as ClsxClassValue);
          }
        }
        if (cStyle) {
          Object.assign(styleOut, cStyle);
        }

        return workingResolved;
      };

      const compute: ComputeFn =
        !refine && computedDefaultCount === 0 && extMetasWithRefineCount === 0
          ? computeOnce
          : (
              resolved,
              userVariantProps,
              skipKeys,
              skipValues,
              classesOut,
              styleOut,
            ) => {
              let remaining = MAX_REFINE_RUNS;
              const protection: RefineProtection | null = canProtectVariants
                ? { variants: null }
                : null;
              const incomingDefaultResolved = resolved;
              let workingResolved = resolved;
              // Latest variant changes from non-converging iterations inside the
              // tracking window. Lazy-init keeps convergent loops allocation-free.
              let unstableChanges: Map<string, VariantChange> | null = null;
              let lastClasses: ClsxClassValue[] = [];
              let lastStyle: StyleValue = {};
              let isFirstRun = true;
              let pass: RefinePass | null = null;

              while (remaining > 0) {
                remaining -= 1;
                const useDirectOutput = isFirstRun;
                const classCount = classesOut.length;
                const nextClasses: ClsxClassValue[] = useDirectOutput
                  ? classesOut
                  : [];
                const nextStyle: StyleValue = useDirectOutput ? styleOut : {};
                const defaultResolved = mergeProtectedIntoBase(
                  incomingDefaultResolved,
                  protection,
                );
                if (!isFirstRun) {
                  pass ??= { frames: [], chainValues: null };
                  pass.chainValues?.clear();
                }
                const nextResolved = computeOnce(
                  workingResolved,
                  userVariantProps,
                  skipKeys,
                  skipValues,
                  nextClasses,
                  nextStyle,
                  protection,
                  defaultResolved,
                  false,
                  pass,
                );

                // No pass has settled before the first one, so it reads the
                // latest values. It settles only when it changed nothing,
                // because a later computed default may replace a value it read.
                if (
                  nextResolved === workingResolved ||
                  (!isFirstRun &&
                    areVariantsEqual(workingResolved, nextResolved))
                ) {
                  if (nextResolved !== workingResolved) {
                    computeOnce(
                      nextResolved,
                      userVariantProps,
                      skipKeys,
                      skipValues,
                      classesOut,
                      styleOut,
                      protection,
                      defaultResolved,
                      true,
                    );
                  } else if (!useDirectOutput) {
                    for (let i = 0; i < nextClasses.length; i++) {
                      classesOut.push(nextClasses[i]);
                    }
                    Object.assign(styleOut, nextStyle);
                  }
                  return nextResolved;
                }

                // `remaining` is checked first: `process.env.NODE_ENV` is an
                // environment lookup in Node, not a property load, and only the
                // last `REFINE_UNSTABLE_TRACKING_WINDOW` passes need it. Bundlers
                // still inline it and drop the block.
                if (
                  remaining < REFINE_UNSTABLE_TRACKING_WINDOW &&
                  process.env.NODE_ENV !== "production"
                ) {
                  if (!unstableChanges) {
                    unstableChanges = new Map<string, VariantChange>();
                  }
                  accumulateUnstableVariantChanges(
                    unstableChanges,
                    workingResolved,
                    nextResolved,
                  );
                }

                if (useDirectOutput) {
                  classesOut.length = classCount;
                  for (const key in styleOut) {
                    if (hasOwn(styleOut, key)) {
                      Reflect.deleteProperty(styleOut, key);
                    }
                  }
                } else {
                  lastClasses = nextClasses;
                  lastStyle = nextStyle;
                }

                workingResolved = nextResolved;
                isFirstRun = false;
              }

              if (process.env.NODE_ENV !== "production") {
                warnRefineLimit({
                  creationFrame,
                  unstableChanges,
                });
              }

              for (let i = 0; i < lastClasses.length; i++) {
                classesOut.push(lastClasses[i]);
              }
              Object.assign(styleOut, lastStyle);
              return workingResolved;
            };

      const resolveRefineOnce: ResolveRefineOnceFn = (
        resolved,
        userVariantProps,
        filterOwnVariants = true,
        protection,
        defaultResolved = resolved,
        pass,
        renderOnly = false,
      ) => {
        let workingResolved = resolved;

        // Visit every extend, as `computeOnce` does, so that disabled values are
        // removed at the same points. A later extend's callbacks can read them.
        for (let i = 0; i < extCount; i++) {
          const resolveExtend = extResolvers[i];
          const beforeExtend = workingResolved;
          if (resolveExtend) {
            const pendingFrame = pass ? extPendingFrames[i] : null;
            if (pass && pendingFrame) {
              pass.frames.push(pendingFrame);
            }
            workingResolved = resolveExtend(
              workingResolved,
              userVariantProps,
              true,
              protection,
              defaultResolved,
              pass,
              renderOnly,
            );
            if (pass && pendingFrame) {
              pass.frames.pop();
            }
            if (restorableKeys.length > 0) {
              workingResolved = restoreOwnValues(
                beforeExtend,
                workingResolved,
                extMetas[i],
                defaultResolved,
                protection,
              );
            }
          }
          workingResolved = filterOwnDisabledVariants(
            workingResolved,
            defaultResolved,
          );
          if (pass?.chainValues) {
            filterOwnDisabledChainValues(pass.chainValues, defaultResolved);
          }
        }

        if (renderOnly) return workingResolved;

        if (computedDefaultCount > 0) {
          workingResolved = runComputedDefaults(
            workingResolved,
            defaultResolved,
            userVariantProps,
            filterOwnVariants,
            protection,
            pass,
          );
        }
        if (refine) {
          const refineResult = runRefineContext(
            workingResolved,
            filterOwnVariants,
            false,
            true,
            protection,
          );
          workingResolved = refineResult.workingResolved;
        }

        return workingResolved;
      };

      const resolveRefine: ResolveRefineFn | null =
        refine || computedDefaultCount > 0 || extMetasWithRefineCount > 0
          ? (resolved, userVariantProps, filterOwnVariants = true) => {
              let remaining = MAX_REFINE_RUNS;
              const protection: RefineProtection | null = canProtectVariants
                ? { variants: null }
                : null;
              const incomingDefaultResolved = resolved;
              let workingResolved = resolved;
              // Latest variant changes from non-converging iterations inside the
              // tracking window. See the compute loop above for the shared
              // rationale.
              let unstableChanges: Map<string, VariantChange> | null = null;
              let pass: RefinePass | null = null;

              while (remaining > 0) {
                remaining -= 1;
                const defaultResolved = mergeProtectedIntoBase(
                  incomingDefaultResolved,
                  protection,
                );
                const nextResolved = resolveRefineOnce(
                  workingResolved,
                  userVariantProps,
                  filterOwnVariants,
                  protection,
                  defaultResolved,
                  pass,
                );

                // The first pass settles only when it changed nothing, for the
                // reason given in the compute loop above.
                if (nextResolved === workingResolved) {
                  return nextResolved;
                }
                if (pass && areVariantsEqual(workingResolved, nextResolved)) {
                  // Match the final pass of the compute loop above, which
                  // removes a disabled value that a callback set after the
                  // extend that disables it.
                  return resolveRefineOnce(
                    nextResolved,
                    userVariantProps,
                    filterOwnVariants,
                    protection,
                    defaultResolved,
                    null,
                    true,
                  );
                }

                // `remaining` is checked first for the reason given in the
                // compute loop above.
                if (
                  remaining < REFINE_UNSTABLE_TRACKING_WINDOW &&
                  process.env.NODE_ENV !== "production"
                ) {
                  if (!unstableChanges) {
                    unstableChanges = new Map<string, VariantChange>();
                  }
                  accumulateUnstableVariantChanges(
                    unstableChanges,
                    workingResolved,
                    nextResolved,
                  );
                }
                workingResolved = nextResolved;
                pass ??= { frames: [], chainValues: null };
                pass.chainValues?.clear();
              }

              if (process.env.NODE_ENV !== "production") {
                warnRefineLimit({
                  creationFrame,
                  unstableChanges,
                });
              }

              return workingResolved;
            }
          : null;

      // Top-level: resolves variants from user props, calls compute, then
      // assembles className and style with user-provided class/style overrides.
      const computeResult = (
        props: RecipeProps<MergedVariants> = EMPTY_DEFAULTS as RecipeProps<MergedVariants>,
      ): {
        className: string;
        style: StyleValue;
        variants: Record<string, unknown>;
        // Whether this result was made for the result cache, so callers can
        // share it.
        cached: boolean;
      } => {
        const propsRecord = props as Record<string, unknown>;

        let resolved: Record<string, unknown> = {};
        Object.assign(resolved, staticDefaults);

        let userVariantProps: Record<string, unknown>;
        if (needsUserVariantProps) {
          const variantProps: Record<string, unknown> = {};
          for (let i = 0; i < variantKeysLength; i++) {
            const key = variantKeys[i];
            if (!hasOwn(propsRecord, key)) continue;
            const value = propsRecord[key];
            variantProps[key] = value;
            if (value === undefined) continue;
            resolved[key] = value;
          }
          userVariantProps = variantProps;
        } else {
          // Fast path: walk variantKeys directly against propsRecord.
          // Own-property checks ensure a polluted Object.prototype can't add
          // values the user didn't pass.
          for (let i = 0; i < variantKeysLength; i++) {
            const key = variantKeys[i];
            if (!hasOwn(propsRecord, key)) continue;
            const v = propsRecord[key];
            if (v === undefined) continue;
            resolved[key] = v;
          }
          userVariantProps = propsRecord;
        }

        if (hasAnyDisabled) {
          const filtered: Record<string, unknown> = {};
          filterDisabledInto(resolved, filtered);
          resolved = filtered;
        }

        // Build allClasses directly. computedBaseClass already has all extend
        // bases joined with config.class — `compute` only adds variant classes
        // on top.
        const allClasses: ClsxClassValue[] = [computedBaseClass];
        const style: StyleValue = {};
        const variants = compute(
          resolved,
          userVariantProps,
          null,
          null,
          allClasses,
          style,
        );

        // Apply user-provided class / className. Own-property checks keep these
        // consistent with the variant props read above: only what the caller
        // passed is applied, never a key inherited from Object.prototype.
        if (hasOwn(propsRecord, "class")) {
          allClasses.push(propsRecord.class as ClsxClassValue);
        }
        if (hasOwn(propsRecord, "className")) {
          allClasses.push(propsRecord.className as ClsxClassValue);
        }

        // Apply user-provided style, read before the own-property check for the
        // same reason as the variant loops above.
        const psv = propsRecord.style;
        if (psv != null && hasOwn(propsRecord, "style")) {
          if (typeof psv === "string") {
            if (psv.length > 0) {
              htmlStyleToStyleValue(psv, style);
            }
          } else if (typeof psv === "object") {
            htmlObjStyleToStyleValue(psv, style);
          }
        }

        return {
          className: transformClass(clsx(allClasses)),
          style,
          variants,
          cached: false,
        };
      };

      // The output depends only on the props that `computeResult` reads, since
      // the README requires callbacks and `transformClass` to be pure. So
      // results are cached by those props when their values are primitives or
      // `style` is an object of primitives. Callers get shared results: the
      // modes copy the style object before they return it.
      type ComputedResult = ReturnType<typeof computeResult>;
      // The props that `computeResult` reads, in cache path order, except
      // `style`. It comes last, after the index `resultPropKeysLength`, because
      // a style object adds a step for each entry. A variant with the name of
      // one of these props takes the place of that prop, so each prop is read
      // once.
      const resultPropKeys: string[] = [];
      for (const key of variantKeys) {
        if (key === "class") continue;
        if (key === "className") continue;
        if (key === "style") continue;
        resultPropKeys.push(key);
      }
      resultPropKeys.push("class", "className");
      const resultPropKeysLength = resultPropKeys.length;
      // A variant named `style` receives the style object itself, and its
      // callback can read more than the entries that a path holds.
      const hasStyleVariant = variantKeys.includes("style");
      let resultCache = createResultCacheNode<ComputedResult>();
      let resultCacheSize = 0;

      // `getResult` takes the own props of a call as a mask, with the bit
      // `1 << i` for `resultPropKeys[i]` and the bit
      // `1 << resultPropKeysLength` for `style`. Reading the own keys once
      // costs less than a `hasOwn` check for each prop. A mask has 32 bits, so
      // a recipe with more props uses `hasOwn`, and so do the calls after a
      // call with many own keys.
      const canMaskOwnProps = resultPropKeysLength < 32;
      const styleBit = canMaskOwnProps ? 1 << resultPropKeysLength : 0;
      // The bit of each prop, made on first use.
      let ownPropBits: Map<string, number> | undefined;
      let lastOwnKeys: readonly string[] = EMPTY_KEYS;
      let lastOwnPropMask = 0;
      let hasOwnCallsLeft = 0;

      // Returns the mask of the own props of `props`, or `undefined` when the
      // call checks its props with `hasOwn`. For an ordinary object, the own
      // keys are the props that `hasOwn` finds, non-enumerable ones included.
      // A Proxy gives them from its `ownKeys` trap.
      const getOwnPropMask = (props: object) => {
        const keys = Object.getOwnPropertyNames(props);
        const keysLength = keys.length;
        if (keysLength > MAX_MASKED_OWN_KEYS) {
          hasOwnCallsLeft = HAS_OWN_CALLS_AFTER_MANY_KEYS;
          return;
        }
        // Calls often pass the same keys as the previous call, in the same
        // order. Comparing the keys costs less than a lookup for each key.
        if (keysLength === lastOwnKeys.length) {
          let i = 0;
          while (i < keysLength && keys[i] === lastOwnKeys[i]) {
            i++;
          }
          if (i === keysLength) {
            return lastOwnPropMask;
          }
        }
        if (!ownPropBits) {
          ownPropBits = new Map();
          for (let i = 0; i < resultPropKeysLength; i++) {
            ownPropBits.set(resultPropKeys[i], 1 << i);
          }
          ownPropBits.set("style", styleBit);
        }
        let mask = 0;
        for (let i = 0; i < keysLength; i++) {
          mask |= ownPropBits.get(keys[i]) ?? 0;
        }
        lastOwnKeys = keys;
        lastOwnPropMask = mask;
        return mask;
      };

      // Follows the steps of `style`, which comes last in a path, from
      // `children`, the children for its slot. With no children, it only checks
      // the style. Returns `null` when the style can't be part of a path.
      const followResultStyleSteps = (
        children: Map<unknown, ResultCacheNode<ComputedResult>> | undefined,
        style: unknown,
        create: boolean,
      ) => {
        // A style object skips the cache when a variant named `style` reads it.
        if (hasStyleVariant && typeof style === "object" && style !== null) {
          return null;
        }
        return followResultCacheStyleSteps(children, style, create);
      };

      // Adds the cache path for the props that `getResult` read, and returns
      // the node at its end. Returns `null` when a style entry getter returns
      // a value that can't be part of a path.
      const createResultPath = (steps: unknown[], style: unknown) => {
        let node: ResultCacheNode<ComputedResult> | undefined = resultCache;
        // The first prop index that the next step can take, so the slot of the
        // next prop is the number of props that the path skips since its
        // previous prop.
        let firstIndex = 0;
        for (let i = 0; i < steps.length; i += 2) {
          // `getResult` puts a prop index before each value.
          const index = steps[i] as number;
          const value = steps[i + 1];
          const parent = node;
          node = followResultCacheStep(
            getResultCacheChildren(node, index - firstIndex, true),
            value,
            true,
          );
          if (node && !node.parent) {
            node.parent = parent;
            node.index = index;
            node.value = value;
          }
          firstIndex = index + 1;
        }
        if (style === undefined) {
          return node;
        }
        return followResultStyleSteps(
          getResultCacheChildren(node, resultPropKeysLength - firstIndex, true),
          style,
          true,
        );
      };

      // Returns the props that `computeResult` resolves for the props that
      // `getResult` read. Only a call that misses or skips the cache needs
      // them.
      const getResultProps = (steps: unknown[], style: unknown) => {
        const props: Record<string, unknown> = {};
        for (let i = 0; i < steps.length; i += 2) {
          // `getResult` puts a prop index before each value.
          const index = steps[i] as number;
          props[resultPropKeys[index]] = steps[i + 1];
        }
        if (style !== undefined) {
          props.style = style;
        }
        return props as RecipeProps<MergedVariants>;
      };

      // Resolves the props that a cache lookup did not find, and stores the
      // result at the end of their path.
      const storeResult = (steps: unknown[], style: unknown) => {
        // A style getter can return another value when read again, so read the
        // style object once more, and take both the path and the result from
        // this copy.
        if (typeof style === "object" && style !== null) {
          style = { ...style };
        }
        const result = computeResult(getResultProps(steps, style));
        // The compute loop deletes style keys when a callback changes a
        // variant, which makes the object slow to copy. A new object keeps the
        // copy on each cache hit fast.
        result.style = { ...result.style };
        result.cached = true;
        if (resultCacheSize >= MAX_CACHED_RESULTS) {
          resultCache = createResultCacheNode();
          resultCacheSize = 0;
        }
        // Counted before the path exists, so the nodes of a path that gets no
        // result still lead to a new cache.
        resultCacheSize++;
        const node = createResultPath(steps, style);
        // Only a style entry getter that returns a value that can't be cached
        // when read again can leave no node here.
        if (node) {
          node.result = result;
        }
        return result;
      };

      const getResult = (
        props: RecipeProps<MergedVariants> = EMPTY_DEFAULTS as RecipeProps<MergedVariants>,
      ) => {
        const propsRecord = props as Record<string, unknown>;
        // Each prop is read once, so an accessor prop can't make a result
        // differ from the path that stores it. The loop follows the cache path
        // while it reads the props, so a hit makes no `steps`. After a miss, it
        // collects the props that it read into `steps`. An own `undefined`
        // prop resolves like a missing one, so it takes no step.
        let node = resultCache;
        let firstIndex = 0;
        let steps: unknown[] | undefined;
        let ownPropMask: number | undefined;
        if (hasOwnCallsLeft > 0) {
          hasOwnCallsLeft--;
        } else if (canMaskOwnProps) {
          ownPropMask = getOwnPropMask(propsRecord);
        }
        for (let i = 0; i < resultPropKeysLength; i++) {
          const name = resultPropKeys[i];
          const isOwn =
            ownPropMask === undefined
              ? hasOwn(propsRecord, name)
              : (ownPropMask & (1 << i)) !== 0;
          if (!isOwn) continue;
          const value = propsRecord[name];
          if (value === undefined) continue;
          if (steps) {
            steps.push(i, value);
            continue;
          }
          const child = isCacheableValue(value)
            ? followResultCacheStep(
                getResultCacheChildren(node, i - firstIndex, false),
                value,
                false,
              )
            : undefined;
          if (child) {
            node = child;
            firstIndex = i + 1;
            continue;
          }
          // The nodes of the path keep the props that the loop read before.
          steps = [];
          pushResultCachePathSteps(node, steps);
          steps.push(i, value);
        }
        const hasStyle =
          ownPropMask === undefined
            ? hasOwn(propsRecord, "style")
            : (ownPropMask & styleBit) !== 0;
        const style = hasStyle ? propsRecord.style : undefined;
        if (steps) {
          // Checking the steps first reads the entries of a style object only
          // when the other props can be cached, so a call that another prop
          // keeps out of the cache reads them once.
          const canCache =
            areCacheableResultSteps(steps) &&
            followResultStyleSteps(undefined, style, false) !== null;
          if (canCache) {
            return storeResult(steps, style);
          }
          return computeResult(getResultProps(steps, style));
        }
        const end =
          style === undefined
            ? node
            : followResultStyleSteps(
                getResultCacheChildren(
                  node,
                  resultPropKeysLength - firstIndex,
                  false,
                ),
                style,
                false,
              );
        const result = end?.result;
        if (result) {
          return result;
        }
        steps = [];
        pushResultCachePathSteps(node, steps);
        if (end === null) {
          return computeResult(getResultProps(steps, style));
        }
        return storeResult(steps, style);
      };

      // Returns a style that the caller can change. Cached results are shared,
      // so their style is copied.
      const getOwnStyle = (result: ComputedResult) => {
        return result.cached ? { ...result.style } : result.style;
      };

      // Adds the debug attribute to a mode result. Call only when `debug` is
      // true.
      const setDebugAttribute = (
        result: Record<string, unknown>,
        props: RecipeProps<MergedVariants>,
        variants: Record<string, unknown>,
      ) => {
        result[DEBUG_ATTRIBUTE] = formatDebugAttribute({
          variantKeys,
          variants,
          incoming: getOwn(props as Record<string, unknown>, DEBUG_ATTRIBUTE),
        });
      };

      const getVariants = (variants?: VariantValues<MergedVariants>) => {
        const variantsRecord = variants ?? EMPTY_DEFAULTS;
        let variantProps = variantsRecord;
        // Copy to the declared variant keys, so the computed defaults that read
        // this record cannot see an undeclared key as an explicitly passed
        // variant, and cannot re-run a caller accessor once per refine pass. The
        // gate is narrower than that purpose: it misses a chain whose only
        // computed default is this recipe's own.
        // See https://github.com/ariakit/clava/issues/494
        if (variants && extMetasWithRefineCount > 0) {
          variantProps = {};
          for (let i = 0; i < variantKeysLength; i++) {
            const key = variantKeys[i];
            if (hasOwn(variantsRecord, key)) {
              variantProps[key] = variantsRecord[key];
            }
          }
        }
        let resolvedVariants = resolveVariantsHot(variantProps);
        if (resolveRefine) {
          resolvedVariants = resolveRefine(
            resolvedVariants,
            variantProps,
            false,
          );
        } else if (canResolveVariants) {
          // No callback in this chain can restore a removed value, so one pass
          // reaches the state that render ends with.
          resolvedVariants = resolveRefineOnce(resolvedVariants, variantProps);
        }
        return resolvedVariants as VariantValues<MergedVariants>;
      };

      // Compute base class (without variants) — includes extended base classes.
      // Plain `clsx` (no `transformClass`): `meta.baseClass` flows back into
      // parent extends as `clsx` input and then through the single
      // `transformClass(clsx(allClasses))` at render time, so applying it here
      // would compound (double for own-render, triple+ for extend chains) and
      // misbehave for non-idempotent transforms.
      const computedBaseClass = hasExtend
        ? clsx(extBaseClassesArr, baseClass)
        : baseClass;

      // Shared closures across the default and modal recipes.
      const classFn = (props: RecipeProps<MergedVariants> = {}) => {
        return getResult(props).className;
      };
      const meta: RecipeMeta = {
        identity,
        extends: extMetas,
        rebuild: (extensions) => build(extensions).meta,
        baseClass: computedBaseClass,
        staticDefaults,
        compute: computeOnce,
        resolveRefine: resolveRefine ? resolveRefineOnce : null,
        resolveVariants: canResolveVariants ? resolveRefineOnce : undefined,
        transformClass,
        functionVariantKeys,
        computedDefaultKeys,
        activeComputedDefaultKeys,
        disabledKeys,
        isDisabledValue,
      };

      const initRecipe = <
        R extends RecipeResult,
        T extends ModalRecipe<MergedVariants, R>,
      >(
        recipe: T,
        propKeys: string[],
        style: T["style"],
      ): T => {
        recipe.class = classFn;
        recipe.style = style;
        recipe.getVariants = getVariants;
        recipe.variantKeys = variantKeys;
        recipe.propKeys = propKeys;
        (recipe as AnyRecipe & RecipeWithMeta)[META_KEY] = meta;
        return recipe;
      };

      // Default recipe
      const defaultRecipe = ((props: RecipeProps<MergedVariants> = {}) => {
        const computed = getResult(props);
        const { className, variants } = computed;
        const result = { class: className, style: getOwnStyle(computed) };
        if (debug) {
          setDebugAttribute(result, props, variants);
        }
        return result;
      }) as Recipe<V, E>;
      initRecipe(defaultRecipe, inputPropsKeys, (props = {}) => {
        return getOwnStyle(getResult(props));
      });

      // JSX recipe
      const jsxRecipe = ((props: RecipeProps<MergedVariants> = {}) => {
        const computed = getResult(props);
        const { className, variants } = computed;
        const result = { className, style: getOwnStyle(computed) };
        if (debug) {
          setDebugAttribute(result, props, variants);
        }
        return result;
      }) as ModalRecipe<MergedVariants, JSXProps>;
      initRecipe(
        jsxRecipe,
        ["className", "style", ...variantKeys],
        (props = {}) => getOwnStyle(getResult(props)),
      );

      // HTML recipe
      const htmlRecipe = ((props: RecipeProps<MergedVariants> = {}) => {
        const { className, style, variants } = getResult(props);
        const result = {
          class: className,
          style: styleValueToHTMLStyle(style),
        };
        if (debug) {
          setDebugAttribute(result, props, variants);
        }
        return result;
      }) as ModalRecipe<MergedVariants, HTMLProps>;
      initRecipe(htmlRecipe, ["class", "style", ...variantKeys], (props = {}) =>
        styleValueToHTMLStyle(getResult(props).style),
      );

      // HTMLObj recipe
      const htmlObjRecipe = ((props: RecipeProps<MergedVariants> = {}) => {
        const { className, style, variants } = getResult(props);
        const result = {
          class: className,
          style: styleValueToHTMLObjStyle(style),
        };
        if (debug) {
          setDebugAttribute(result, props, variants);
        }
        return result;
      }) as ModalRecipe<MergedVariants, HTMLObjProps>;
      initRecipe(
        htmlObjRecipe,
        ["class", "style", ...variantKeys],
        (props = {}) => styleValueToHTMLObjStyle(getResult(props).style),
      );

      defaultRecipe.jsx = jsxRecipe;
      defaultRecipe.html = htmlRecipe;
      defaultRecipe.htmlObj = htmlObjRecipe;

      return { recipe: defaultRecipe, meta };
    };
    return build(initialExtensions);
  };

  const cv = <V extends Variants = {}, const E extends AnyRecipe[] = []>(
    config: CVConfig<V, E> = {},
  ): InferredRecipe<V, E> => buildRecipe(config).recipe;

  return { cv, cx: transformedCx };
}

export const cv = /* @__PURE__ */ (() => create().cv)();

/**
 * Joins class values without applying a class transform.
 *
 * This behaves like the `cx` function returned by `create()` with no options.
 */
export function cx(...classes: ClsxClassValue[]) {
  return clsx(classes);
}
