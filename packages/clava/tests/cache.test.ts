import { describe, expect, test, vi } from "vitest";
import { create, cv } from "../src/index.ts";
import {
  CONFIGS,
  createCVFromConfig,
  getConfigDescription,
  getConfigMode,
  getConfigTransformClass,
  getModeRecipe,
  getStyleClass,
} from "./_utils.ts";

// A function variant that tells `-0` from `0`.
function sign(value: number) {
  return Object.is(value, -0) ? "negative" : "positive";
}

// Each call returns its own style object, so a caller that changes one doesn't
// change the result of a later call.
function createBlueRecipe() {
  return cv({ style: { color: "blue" } });
}

for (const config of Object.values(CONFIGS)) {
  const mode = getConfigMode(config);
  const createCV = createCVFromConfig(config);
  const cls = getConfigTransformClass(config);

  // A function variant spy shows each time the recipe resolves its props.
  const createRecipe = () => {
    const size = vi.fn(
      (value: string | number | null) => `size-${String(value)}`,
    );
    const recipe = getModeRecipe(
      mode,
      createCV({
        class: "base",
        variants: { size, tone: { soft: "soft", loud: "loud" } },
      }),
    );
    return { recipe, size };
  };

  describe(getConfigDescription(config), () => {
    test("same primitive props resolve once", () => {
      const { recipe, size } = createRecipe();
      const first = recipe({ size: "lg", tone: "soft", className: "custom" });
      const second = recipe({ size: "lg", tone: "soft", className: "custom" });
      expect(size).toHaveBeenCalledTimes(1);
      expect(getStyleClass(second)).toEqual(getStyleClass(first));
      expect(getStyleClass(second)).toEqual({
        class: cls("base soft size-lg custom"),
      });
    });

    test("different values resolve again", () => {
      const { recipe, size } = createRecipe();
      const small = recipe({ size: "sm" });
      const large = recipe({ size: "lg" });
      expect(size).toHaveBeenCalledTimes(2);
      expect(getStyleClass(small)).toEqual({ class: cls("base size-sm") });
      expect(getStyleClass(large)).toEqual({ class: cls("base size-lg") });
    });

    test("a number and a string with the same text resolve separately", () => {
      const { recipe, size } = createRecipe();
      recipe({ size: 1 });
      recipe({ size: "1" });
      expect(size).toHaveBeenCalledTimes(2);
    });

    test("style objects with the same entries resolve once", () => {
      const { recipe, size } = createRecipe();
      const first = recipe({ size: "lg", style: { marginTop: 4 } });
      const second = recipe({ size: "lg", style: { marginTop: 4 } });
      const other = recipe({ size: "lg", style: { marginTop: 8 } });
      expect(size).toHaveBeenCalledTimes(2);
      expect(getStyleClass(second)).toEqual(getStyleClass(first));
      expect(getStyleClass(other)).not.toEqual(getStyleClass(first));
    });

    test("a different class or className resolves again", () => {
      const { recipe, size } = createRecipe();
      recipe({ size: "lg", className: "a" });
      const className = recipe({ size: "lg", className: "b" });
      recipe({ size: "lg", class: "a" });
      const classProp = recipe({ size: "lg", class: "b" });
      expect(size).toHaveBeenCalledTimes(4);
      expect(getStyleClass(className)).toEqual({
        class: cls("base size-lg b"),
      });
      expect(getStyleClass(classProp)).toEqual({
        class: cls("base size-lg b"),
      });
    });

    test("the same value in different variants resolves separately", () => {
      const { recipe } = createRecipe();
      const size = recipe({ size: "soft" });
      const tone = recipe({ tone: "soft" });
      expect(getStyleClass(size)).toEqual({ class: cls("base size-soft") });
      expect(getStyleClass(tone)).toEqual({ class: cls("base soft") });
    });

    test("null and undefined resolve separately", () => {
      const { recipe } = createRecipe();
      const empty = recipe({ size: undefined });
      const nullSize = recipe({ size: null });
      expect(getStyleClass(empty)).toEqual({ class: cls("base") });
      expect(getStyleClass(nullSize)).toEqual({ class: cls("base size-null") });
    });

    test("an own undefined variant reads the result of a missing one", () => {
      const tone = vi.fn(() => "loud" as const);
      const recipe = getModeRecipe(
        mode,
        createCV({
          variants: {
            size: { sm: "sm", lg: "lg" },
            tone: { soft: "soft", loud: "loud" },
          },
          defaultVariants: { tone },
          refine: ({ variants }) =>
            variants.tone === "loud" ? "refined" : null,
        }),
      );
      const missing = recipe({ size: "lg" });
      const calls = tone.mock.calls.length;
      const own = recipe({ size: "lg", tone: undefined });
      // The computed default doesn't run again, because the second call reads
      // the cached result.
      expect(tone).toHaveBeenCalledTimes(calls);
      expect(getStyleClass(own)).toEqual(getStyleClass(missing));
      expect(getStyleClass(own)).toEqual({ class: cls("lg loud refined") });
    });

    test("an own undefined class, className, or style reads the cached result", () => {
      const { recipe, size } = createRecipe();
      const missing = recipe({ size: "lg" });
      const own = recipe({
        size: "lg",
        class: undefined,
        className: undefined,
        style: undefined,
      });
      expect(size).toHaveBeenCalledTimes(1);
      expect(getStyleClass(own)).toEqual(getStyleClass(missing));
      expect(getStyleClass(own)).toEqual({ class: cls("base size-lg") });
    });

    test("-0 and 0 resolve separately", () => {
      const recipe = getModeRecipe(mode, createCV({ variants: { sign } }));
      const zero = recipe({ sign: 0 });
      const negativeZero = recipe({ sign: -0 });
      expect(getStyleClass(zero)).toEqual({ class: cls("positive") });
      expect(getStyleClass(negativeZero)).toEqual({ class: cls("negative") });
    });

    test("a style string and a variant with the same value resolve separately", () => {
      const { recipe } = createRecipe();
      recipe({ size: "color: red" });
      const style = recipe({ style: "color: red" });
      expect(getStyleClass(style)).toEqual({
        class: cls("base"),
        color: "red",
      });
    });

    test("a style string and a className with the same value resolve separately", () => {
      const { recipe } = createRecipe();
      // className is the last prop before style, so these paths take
      // neighboring slots.
      recipe({ className: "color: red" });
      recipe({ size: "lg", className: "color: red" });
      const root = recipe({ style: "color: red" });
      const style = recipe({ size: "lg", style: "color: red" });
      expect(getStyleClass(root)).toEqual({ class: cls("base"), color: "red" });
      expect(getStyleClass(style)).toEqual({
        class: cls("base size-lg"),
        color: "red",
      });
    });

    test("style objects with different entry names resolve separately", () => {
      const { recipe } = createRecipe();
      recipe({ style: { color: "red" } });
      const background = recipe({ style: { background: "red" } });
      expect(getStyleClass(background)).toEqual({
        class: cls("base"),
        background: "red",
      });
    });

    test("a class value that is not a primitive skips the cache", () => {
      const { recipe, size } = createRecipe();
      // The same array, so a cache keyed by the array would hit.
      const classes = ["a", "b"];
      const first = recipe({ size: "lg", class: classes });
      const second = recipe({ size: "lg", class: classes });
      expect(size).toHaveBeenCalledTimes(2);
      expect(getStyleClass(second)).toEqual({ class: cls("base size-lg a b") });
      expect(getStyleClass(second)).toEqual(getStyleClass(first));
    });

    test("an accessor prop is read once when a value skips the cache", () => {
      const { recipe } = createRecipe();
      const get = vi.fn(() => "lg");
      const props = Object.defineProperty({ class: ["a"] }, "size", {
        enumerable: true,
        get,
      });
      recipe(props);
      expect(get).toHaveBeenCalledTimes(1);
    });

    test("a style getter can't make a result differ from its style", () => {
      const { recipe } = createRecipe();
      let reads = 0;
      const style = Object.defineProperty({}, "color", {
        enumerable: true,
        get: () => `color-${++reads}`,
      });
      recipe({ style });
      // Each value that the getter returned resolves to its own style, cached
      // or not.
      const count = reads;
      for (let i = 1; i <= count; i++) {
        const props = recipe({ style: { color: `color-${i}` } });
        expect(getStyleClass(props)).toEqual({
          class: cls("base"),
          color: `color-${i}`,
        });
      }
    });

    test("an accessor prop is read once per call", () => {
      const { recipe } = createRecipe();
      const get = vi.fn(() => "lg");
      const props = Object.defineProperty({}, "size", {
        enumerable: true,
        get,
      });
      recipe(props);
      expect(get).toHaveBeenCalledTimes(1);
      recipe(props);
      expect(get).toHaveBeenCalledTimes(2);
    });

    test("an inherited accessor prop is not read", () => {
      const { recipe } = createRecipe();
      const getSize = vi.fn(() => "lg");
      const getStyle = vi.fn(() => ({ color: "red" }));
      const props = Object.create(
        Object.defineProperties(
          {},
          {
            size: { enumerable: true, get: getSize },
            style: { enumerable: true, get: getStyle },
          },
        ),
      );
      expect(getStyleClass(recipe(props))).toEqual({ class: cls("base") });
      // The second call reads the cached result.
      expect(getStyleClass(recipe(props))).toEqual({ class: cls("base") });
      expect(getSize).not.toHaveBeenCalled();
      expect(getStyle).not.toHaveBeenCalled();
    });

    test("an accessor prop is read once when a later prop misses the cache", () => {
      const { recipe } = createRecipe();
      recipe({ size: "lg" });
      const get = vi.fn(() => "lg");
      // `size` comes before `tone`, so the call finds `size` in the cache
      // before `tone` misses.
      const props = Object.defineProperty({ tone: "soft" } as const, "size", {
        enumerable: true,
        get,
      });
      expect(getStyleClass(recipe(props))).toEqual({
        class: cls("base soft size-lg"),
      });
      expect(get).toHaveBeenCalledTimes(1);
    });

    test("-0 keeps its sign when a later prop misses the cache", () => {
      const recipe = getModeRecipe(
        mode,
        createCV({ variants: { sign, size: { lg: "lg" } } }),
      );
      recipe({ sign: -0 });
      const props = recipe({ sign: -0, size: "lg" });
      expect(getStyleClass(props)).toEqual({ class: cls("lg negative") });
    });

    test("a non-enumerable own prop is read", () => {
      const { recipe, size } = createRecipe();
      const props = Object.defineProperties(
        {},
        {
          size: { value: "lg" },
          className: { value: "custom" },
          style: { value: { color: "red" } },
        },
      );
      const expected = { class: cls("base size-lg custom"), color: "red" };
      expect(getStyleClass(recipe(props))).toEqual(expected);
      // The second call reads the cached result.
      expect(getStyleClass(recipe(props))).toEqual(expected);
      expect(size).toHaveBeenCalledTimes(1);
    });

    test("an accessor prop that returns undefined is read once per call", () => {
      const { recipe } = createRecipe();
      const get = vi.fn(() => undefined);
      const props = Object.defineProperty({}, "size", {
        enumerable: true,
        get,
      });
      expect(getStyleClass(recipe(props))).toEqual({ class: cls("base") });
      expect(get).toHaveBeenCalledTimes(1);
      recipe(props);
      expect(get).toHaveBeenCalledTimes(2);
    });
  });
}

describe("variant names", () => {
  test("a variant named class is read once", () => {
    const recipe = cv({ variants: { class: { a: "variant-a" } } });
    const get = vi.fn(() => "a");
    recipe(Object.defineProperty({}, "class", { enumerable: true, get }));
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("a variant named className is read once", () => {
    const recipe = cv({ variants: { className: { a: "variant-a" } } });
    const get = vi.fn(() => "a");
    recipe(Object.defineProperty({}, "className", { enumerable: true, get }));
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("a variant named style is read once", () => {
    const recipe = cv({ variants: { style: { x: "variant-x" } } });
    const get = vi.fn(() => "x");
    recipe(Object.defineProperty({}, "style", { enumerable: true, get }));
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("a variant named style receives the style object after a miss", () => {
    const style = vi.fn((value: { color?: string }) =>
      value.color === "red" ? "red" : "other",
    );
    const recipe = cv({ variants: { style, size: { lg: "lg" } } });
    // `size` misses the cache first, and the callback still receives the
    // object itself, with its non-enumerable entry.
    const value = Object.defineProperty({}, "color", { value: "red" });
    expect(recipe({ size: "lg", style: value }).class).toBe("lg red");
    expect(style.mock.lastCall?.[0]).toBe(value);
  });

  test("a variant named style receives the style object", () => {
    const style = vi.fn((value: { color?: string }) =>
      value.color === "red" ? "red" : "other",
    );
    const recipe = cv({ variants: { style } });
    // A non-enumerable entry is not part of a cache path, but the callback
    // reads it.
    const value = Object.defineProperty({}, "color", { value: "red" });
    expect(recipe({ style: value }).class).toBe("red");
    expect(style.mock.calls[0]?.[0]).toBe(value);
    // An object with the same enumerable entries doesn't read a cached result.
    const blue = Object.defineProperty({}, "color", { value: "blue" });
    expect(recipe({ style: blue }).class).toBe("other");
    expect(style.mock.lastCall?.[0]).toBe(blue);
  });
});

describe("props with many keys", () => {
  test("calls after a call with many own keys read only own props", () => {
    const transformClass = vi.fn((className: string) => className);
    const recipe = create({ transformClass }).cv({
      variants: { size: { lg: "lg" }, tone: { loud: "loud" } },
    });
    // More own keys than a recipe takes as a mask, so this call and the next
    // ones check each prop with `hasOwn`.
    const many = { size: "lg" } as const;
    for (let i = 0; i < 20; i++) {
      Object.defineProperty(many, `data-${i}`, {
        value: "x",
        enumerable: true,
      });
    }
    expect(recipe(many).class).toBe("lg");
    const props: { className: string } = Object.create({
      tone: "loud",
      style: { color: "red" },
    });
    Object.defineProperty(props, "size", { value: "lg" });
    props.className = "custom";
    const expected = { class: "lg custom", style: {} };
    expect(recipe(props)).toEqual(expected);
    expect(recipe(props)).toEqual(expected);
    // The last call reads the cached result.
    expect(transformClass).toHaveBeenCalledTimes(2);
  });
});

describe("recipes with many props", () => {
  // A recipe reads its own props as a 32-bit mask, with a bit for each
  // variant, class, className, and style. 29 variants fill the mask, and 30
  // need more bits than it has.
  for (const count of [29, 30]) {
    test(`${count} variants read own props and ignore inherited ones`, () => {
      const variants: Record<`v${number}`, { on: string }> = {};
      for (let i = 0; i < count; i++) {
        variants[`v${i}`] = { on: `v${i}` };
      }
      const transformClass = vi.fn((className: string) => className);
      const recipe = create({ transformClass }).cv({ variants });
      const last = `v${count - 1}`;
      const props: { className: string; style: { color: string } } =
        Object.create({ v0: "on" });
      Object.defineProperty(props, last, { value: "on" });
      props.className = "custom";
      props.style = { color: "red" };
      const expected = { class: `${last} custom`, style: { color: "red" } };
      expect(recipe(props)).toEqual(expected);
      expect(recipe(props)).toEqual(expected);
      // The second call reads the cached result.
      expect(transformClass).toHaveBeenCalledTimes(1);
    });
  }
});

describe("calls that skip the cache", () => {
  test("don't fill the cache", () => {
    const transformClass = vi.fn((className: string) => className);
    const recipe = create({ transformClass }).cv({
      variants: { size: { lg: "lg" } },
    });
    recipe({ size: "lg" });
    // As many calls as a full cache holds, so a cache that kept them would
    // start over and drop the first call.
    for (let i = 0; i < 500; i++) {
      recipe({ size: "lg", class: ["a"] });
    }
    transformClass.mockClear();
    recipe({ size: "lg" });
    expect(transformClass).not.toHaveBeenCalled();
  });

  test("read style entries once when another prop skips the cache", () => {
    const recipe = cv({ variants: { size: { lg: "lg" } } });
    const get = vi.fn(() => "red");
    const style = Object.defineProperty({}, "color", { enumerable: true, get });
    recipe({ size: "lg", class: ["a"], style });
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("cache size", () => {
  test("a full cache starts over", () => {
    const size = vi.fn((value: number) => `size-${value}`);
    const recipe = cv({ variants: { size } });
    for (let i = 0; i <= 500; i++) {
      recipe({ size: i });
    }
    expect(size).toHaveBeenCalledTimes(501);
    // The last call started a new cache, so it keeps only that call.
    recipe({ size: 500 });
    expect(size).toHaveBeenCalledTimes(501);
    recipe({ size: 0 });
    expect(size).toHaveBeenCalledTimes(502);
  });
});

describe("transformClass", () => {
  test("doesn't run again for a cached call", () => {
    const transformClass = vi.fn((className: string) => className);
    const recipe = create({ transformClass }).cv({ class: "base" });
    recipe();
    recipe();
    expect(transformClass).toHaveBeenCalledTimes(1);
  });
});

describe("returned styles", () => {
  test("recipe", () => {
    const recipe = createBlueRecipe();
    const first = recipe();
    first.style.color = "red";
    expect(recipe().style).toEqual({ color: "blue" });
  });

  test("recipe.jsx", () => {
    const recipe = createBlueRecipe();
    const first = recipe.jsx();
    first.style.color = "red";
    expect(recipe.jsx().style).toEqual({ color: "blue" });
  });

  test("recipe.style", () => {
    const recipe = createBlueRecipe();
    const first = recipe.style();
    first.color = "red";
    expect(recipe.style()).toEqual({ color: "blue" });
  });

  test("recipe.jsx.style", () => {
    const recipe = createBlueRecipe();
    const first = recipe.jsx.style();
    first.color = "red";
    expect(recipe.jsx.style()).toEqual({ color: "blue" });
  });

  test("recipe.htmlObj", () => {
    const recipe = createBlueRecipe();
    const first = recipe.htmlObj();
    first.style.color = "red";
    expect(recipe.htmlObj().style).toEqual({ color: "blue" });
  });
});
