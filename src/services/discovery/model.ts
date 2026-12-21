import type { SearchResult } from '../tmdb';

// Random indexing learns word vectors from the plots that contain each term.
// The corpus is rebuilt from this profile and the candidate pool, so removing
// a viewing also removes its training example. No model files or service calls.
const DIM = 96;
const stop = new Set('this that their there these those what have with they when where which into from about finds after during before world must only lives then life them some through take while first more than been will becomes once under himself herself years together young against between other over'.split(' '));
function terms(item: SearchResult) {
  const words = item.overview?.toLowerCase().match(/[\p{L}]{4,}/gu) ?? [];
  return [...new Set([...words.filter((w) => !stop.has(w)).slice(0, 60), ...(item.keywords ?? []).flatMap(k => [k, ...k.split(' ')])])];
}

function add(out: Float32Array, vector: Float32Array, weight: number) {
  for (let i = 0; i < DIM; i++) out[i] += weight * vector[i];
}

function dot(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < DIM; i++) sum += a[i] * b[i];
  return sum;
}

function normalize(a: Float32Array) {
  const norm = Math.sqrt(dot(a, a)) || 1;
  for (let i = 0; i < DIM; i++) a[i] /= norm;
  return a;
}

function embeddings(items: SearchResult[]) {
  const docs = items.map(terms);
  const index = new Map<string, { context: Float32Array; count: number }>();
  for (const [i, words] of docs.entries()) {
    // A deterministic sparse random vector per document. Words that occur
    // together pick up the same coordinates, even with different spellings.
    let seed = (items[i].id || i + 1) ^ (items[i].kind === 'tv' ? 1021 : 4391);
    const vector = new Float32Array(DIM);
    for (let j = 0; j < 12; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      vector[(seed >>> 8) % DIM] += seed & 0x80000000 ? 1 : -1;
    }
    for (const word of words) {
      const entry = index.get(word) ?? { context: new Float32Array(DIM), count: 0 };
      entry.count++;
      add(entry.context, vector, 1);
      index.set(word, entry);
    }
  }
  for (const { context } of index.values()) normalize(context);
  return docs.map((words) => {
    const v = new Float32Array(DIM);
    for (const word of words) {
      const { context, count } = index.get(word)!;
      if (count > 1) add(v, context, Math.log(1 + items.length / count));
    }
    return normalize(v);
  });
}

// A recent completion or explicit rating can train the classifier. Weaker
// evidence still contributes to the plot vector, without becoming a label.
export const LABEL_WEIGHT = 0.65;
export interface Example { item: SearchResult; weight: number }

export function fitTaste(examples: Example[], candidates: SearchResult[], groups: string[] = []) {
  const corpus = [...examples.map(e => e.item), ...candidates];
  const vectors = embeddings(corpus);
  const mean = new Float32Array(DIM);
  const weights = new Float32Array(DIM);
  const coefficients = new Map<string, number>();
  const features = corpus.map((item) => [
    ...(item.genres ?? []).map(g => 'genre:' + g),
    ...(item.people ?? []).slice(0, 12).map(p => 'person:' + p),
    ...(item.keywords ?? []).slice(0, 12).map(k => 'key:' + k),
    ...(item.language ? ['language:' + item.language] : []),
  ]);
  for (const [i, e] of examples.entries()) add(mean, vectors[i], e.weight);
  normalize(mean);
  // Reuse the same 96-dimensional embeddings. A smaller recurring interest
  // can match a plot even if it barely moves the overall profile average.
  const centers = groups.map(genre => {
    const center = new Float32Array(DIM);
    for (const [i, e] of examples.entries()) {
      if (e.weight >= LABEL_WEIGHT && e.item.genres?.includes(genre)) add(center, vectors[i], e.weight);
    }
    return { genre, center: normalize(center) };
  });

  // Fit a regularized logistic classifier once there is evidence on both sides.
  // Saves alone shouldn't be treated as completed plays or negative examples.
  const train = examples.map((e, i) => ({ ...e, i })).filter(e => Math.abs(e.weight) >= LABEL_WEIGHT);
  const negatives = train.filter(e => e.weight < 0).length;
  const positives = train.length - negatives;
  const learned = train.length >= 10 && Math.min(positives, negatives) >= 2;
  const logit = (i: number) => dot(weights, vectors[i]) + features[i].reduce((s, k) => s + (coefficients.get(k) ?? 0), 0);
  if (learned) {
    for (let pass = 0; pass < 10; pass++) {
      const grad = new Float32Array(DIM);
      const updates = new Map<string, number>();
      for (const { i, weight } of train) {
        const target = weight > 0 ? 1 : 0;
        const update = (target - 1 / (1 + Math.exp(-logit(i)))) * Math.abs(weight) / (target ? positives : negatives);
        add(grad, vectors[i], update);
        for (const key of features[i]) updates.set(key, (updates.get(key) ?? 0) + update);
      }
      for (let j = 0; j < DIM; j++) weights[j] = 0.95 * weights[j] + grad[j];
      for (const [key, delta] of updates) coefficients.set(key, 0.95 * (coefficients.get(key) ?? 0) + delta);
    }
  }
  return {
    learned,
    score: (index: number) => {
      const i = examples.length + index;
      const overall = dot(mean, vectors[i]);
      const baseline = Math.max(0, overall);
      let best = baseline;
      for (const { genre, center } of centers) {
        if (candidates[index].genres?.includes(genre)) best = Math.max(best, dot(center, vectors[i]));
      }
      const similarity = overall + 0.5 * (best - baseline);
      return 0.32 * similarity + (learned ? 0.27 * Math.tanh(logit(i)) : 0);
    },
  };
}
