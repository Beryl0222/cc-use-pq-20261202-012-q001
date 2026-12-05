import {
  type Concept, type Glossary, type CatalogEntry, type ExpectedQuantity,
  type Caption, type Language, type QuantityKind, type Token, type Sentence,
  type TermAnalysis, type Mention, type TermAmbiguity, type VariantCatalog,
  type VariantDimension, type VariantRule,
  asArray, asBoolean, asId, asLanguage, asPositive, asRecord, asText,
  checkUnique, compareSpans, fail,
} from './model.js';
import { phraseKeys } from './text.js';

const categories = ['material', 'product', 'property', 'packaging', 'shipping'] as const;
const quantityKinds = ['count', 'length', 'mass', 'duration'] as const;
const variantDimensions = ['material', 'shaft', 'audience', 'other'] as const;

function ids(value: unknown, context: string): string[] {
  const result = asArray(value, context).map(item => asId(item, context));
  checkUnique(result, item => item, context);
  return result;
}

function parseConcept(value: unknown): Concept {
  const raw = asRecord(value, '术语');
  const category = raw.category as Concept['category'];
  if (!categories.includes(category)) {
    fail('INVALID_GLOSSARY', '术语类别不受支持');
  }
  const phrases = asArray(raw.phrases, '表达式').map(item => {
    const phrase = asRecord(item, '表达式');
    const language = asLanguage(phrase.language, '表达式');
    const text = asText(phrase.text, '表达式', 120);
    const keys = phraseKeys(text, language);
    if (!keys.length || keys.length > 16) {
      fail('INVALID_GLOSSARY', '表达式长度不合法: ' + text);
    }
    return { language, text };
  });
  if (!phrases.length) {
    fail('INVALID_GLOSSARY', '术语必须至少有一个表达式');
  }
  checkUnique(phrases, p => p.language + ':' + phraseKeys(p.text, p.language).join(' '), '表达式');
  let dimension: VariantDimension | undefined;
  if (raw.dimension !== undefined) {
    if (typeof raw.dimension !== 'string' ||
        !variantDimensions.includes(raw.dimension as VariantDimension)) {
      fail('INVALID_GLOSSARY', '术语维度不受支持: ' + String(raw.dimension));
    }
    dimension = raw.dimension as VariantDimension;
  }
  return {
    id: asId(raw.id, '术语编号'),
    label: asText(raw.label, '术语名称', 120),
    category,
    dimension,
    phrases,
    required: asBoolean(raw.required, '默认必须表达'),
    incompatible: ids(raw.incompatible, '不相容术语'),
  };
}

export function parseGlossary(value: unknown): Glossary {
  const raw = asRecord(value, '术语表');
  const concepts = asArray(raw.concepts, '术语表内容').map(parseConcept);
  if (concepts.length > 3000 || concepts.length === 0) {
    fail('INVALID_GLOSSARY', '术语表应包含 1 至 3000 个术语');
  }
  checkUnique(concepts, item => item.id, '术语编号');
  const existing = new Set(concepts.map(concept => concept.id));
  for (const concept of concepts) {
    for (const other of concept.incompatible) {
      if (concept.id === other || !existing.has(other)) {
        fail('INVALID_GLOSSARY', '不相容术语编号无效: ' + other);
      }
    }
  }
  return {
    version: asId(raw.version, '术语表版本'),
    concepts,
  };
}

export function parseExpectedQuantity(value: unknown): ExpectedQuantity {
  const raw = asRecord(value, '商品数量约束');
  const kind = raw.kind as QuantityKind;
  if (!quantityKinds.includes(kind)) {
    fail('INVALID_CATALOG', '数量类别不受支持');
  }
  return {
    slot: asId(raw.slot, '数量约束名称'),
    kind,
    value: asPositive(raw.value, '数量约束的规范值'),
  };
}

function parseVariantRule(value: unknown, known: Set<string>, context: string): VariantRule {
  const raw = asRecord(value, context + '规格');
  const id = asId(raw.id, '规格编号');
  const name = asText(raw.name ?? raw.label ?? id, '规格名称', 120);
  const concepts = ids(raw.concepts ?? [], '规格属性术语');
  for (const conceptId of concepts) {
    if (!known.has(conceptId)) {
      fail('INVALID_CATALOG', '规格引用未登记的术语: ' + conceptId);
    }
  }
  const quantities = asArray(raw.quantities ?? [], '规格数量约束')
    .map(parseExpectedQuantity);
  checkUnique(quantities, q => q.slot, '规格数量约束名称');
  return { id, name, concepts, quantities };
}

export function parseVariantCatalog(value: unknown, glossary: Glossary): VariantCatalog {
  const raw = asRecord(value, '规格目录');
  const known = new Set(glossary.concepts.map(concept => concept.id));
  const sharedConcepts = ids(raw.sharedConcepts ?? [], '全规格共享属性');
  for (const conceptId of sharedConcepts) {
    if (!known.has(conceptId)) {
      fail('INVALID_CATALOG', '共享属性引用未登记的术语: ' + conceptId);
    }
  }
  const sharedQuantities = asArray(raw.sharedQuantities ?? [], '全规格共享数量')
    .map(parseExpectedQuantity);
  checkUnique(sharedQuantities, q => q.slot, '全规格共享数量名称');
  const items = asArray(raw.items, '具名变体').map((item, index) =>
    parseVariantRule(item, known, '第 ' + (index + 1) + ' 个'));
  if (!items.length) {
    fail('INVALID_CATALOG', '规格目录至少需要一个具名变体');
  }
  checkUnique(items, item => item.id, '规格编号');
  for (const item of items) {
    for (const conceptId of item.concepts) {
      if (sharedConcepts.includes(conceptId)) {
        fail('INVALID_CATALOG', '术语 ' + conceptId + ' 不能同时是共享属性和规格自有属性');
      }
    }
    for (const quantity of item.quantities) {
      if (sharedQuantities.some(q => q.slot === quantity.slot)) {
        fail('INVALID_CATALOG', '数量槽位 ' + quantity.slot + ' 不能同时属于共享和具体规格');
      }
    }
  }
  return { sharedConcepts, sharedQuantities, items };
}

export function parseCatalog(value: unknown, glossary: Glossary): CatalogEntry[] {
  const known = new Set(glossary.concepts.map(c => c.id));
  const entries = asArray(value, '商品目录').map(item => {
    const raw = asRecord(item, '商品');
    const requiredConcepts = ids(raw.requiredConcepts, '必须表达的术语');
    const allowedConcepts = ids(raw.allowedConcepts, '可表达的术语');
    for (const id of [...requiredConcepts, ...allowedConcepts]) {
      if (!known.has(id)) {
        fail('INVALID_CATALOG', '商品引用未登记的术语: ' + id);
      }
    }
    if (requiredConcepts.some(id => !allowedConcepts.includes(id))) {
      fail('INVALID_CATALOG', '必须表达的术语应属于可表达术语');
    }
    const quantities = asArray(raw.quantities, '数量约束').map(parseExpectedQuantity);
    checkUnique(quantities, q => q.slot, '数量约束名称');
    const variants = raw.variants === undefined
      ? undefined
      : parseVariantCatalog(raw.variants, glossary);
    if (variants) {
      const registered = new Set([
        ...variants.sharedConcepts,
        ...variants.items.flatMap(rule => rule.concepts),
      ]);
      for (const conceptId of registered) {
        if (!allowedConcepts.includes(conceptId)) {
          fail('INVALID_CATALOG', '规格属性术语应属于商品 allowedConcepts: ' + conceptId);
        }
      }
    }
    return {
      id: asId(raw.id, '商品编号'),
      title: asText(raw.title, '商品标题', 200),
      requiredConcepts,
      allowedConcepts,
      quantities,
      variants,
    };
  });
  checkUnique(entries, item => item.id, '商品编号');
  return entries;
}

export function parseCaption(value: unknown): Caption {
  const raw = asRecord(value, '文案');
  const sourceLanguage = asLanguage(raw.sourceLanguage, '原文');
  const targetLanguage = asLanguage(raw.targetLanguage, '译文');
  if (sourceLanguage === targetLanguage) {
    fail('INVALID_INPUT', '原文与译文语言必须不同');
  }
  return {
    productId: asId(raw.productId, '商品编号'),
    sourceLanguage,
    sourceText: asText(raw.sourceText, '原文'),
    targetLanguage,
    targetText: asText(raw.targetText, '译文'),
  };
}

interface TrieNode {
  next: Map<string, TrieNode>;
  terminal: Set<string>;
}

interface Candidate {
  from: number;
  to: number;
  concepts: string[];
}

function node(): TrieNode {
  return {
    next: new Map(),
    terminal: new Set(),
  };
}

function candidateWeight(candidate: Candidate): number {
  const length = candidate.to - candidate.from;
  return length * length;
}

export class TermMatcher {
  private readonly roots = new Map<Language, TrieNode>();

  constructor(glossary: Glossary) {
    for (const concept of glossary.concepts) {
      for (const phrase of concept.phrases) {
        let root = this.roots.get(phrase.language);
        if (!root) {
          root = node();
          this.roots.set(phrase.language, root);
        }
        let cursor = root;
        for (const key of phraseKeys(phrase.text, phrase.language)) {
          let child = cursor.next.get(key);
          if (!child) {
            child = node();
            cursor.next.set(key, child);
          }
          cursor = child;
        }
        cursor.terminal.add(concept.id);
      }
    }
  }

  private candidates(tokens: Token[], start: number, root: TrieNode): Candidate[] {
    const result: Candidate[] = [];
    let cursor: TrieNode | undefined = root;
    for (let end = start; end < tokens.length && end - start < 16; end++) {
      cursor = cursor.next.get(tokens[end].key);
      if (!cursor) {
        break;
      }
      if (cursor.terminal.size > 0) {
        result.push({
          from: start,
          to: end + 1,
          concepts: [...cursor.terminal].sort(),
        });
      }
    }
    return result;
  }

  match(sentence: Sentence, language: Language): TermAnalysis {
    const root = this.roots.get(language);
    if (!root) {
      return { matches: [], ambiguities: [] };
    }
    const tokens = sentence.tokens;
    const scores = new Array<number>(tokens.length + 1).fill(0);
    const choices = new Array<Candidate | undefined>(tokens.length);
    for (let i = tokens.length - 1; i >= 0; i--) {
      scores[i] = scores[i + 1];
      for (const candidate of this.candidates(tokens, i, root)) {
        const score = candidateWeight(candidate) + scores[candidate.to];
        const previous = choices[i];
        if (score > scores[i] || (score === scores[i] &&
          (!previous || candidate.to > previous.to))) {
          scores[i] = score;
          choices[i] = candidate;
        }
      }
    }
    const matches: Mention[] = [];
    const ambiguities: TermAmbiguity[] = [];
    for (let i = 0; i < tokens.length;) {
      const choice = choices[i];
      if (!choice) {
        i++;
        continue;
      }
      const start = tokens[i].start;
      const end = tokens[choice.to - 1].end;
      const text = sentence.text.slice(start - sentence.start, end - sentence.start);
      if (choice.concepts.length > 1) {
        ambiguities.push({
          start,
          end,
          text,
          concepts: choice.concepts,
        });
      } else {
        matches.push({
          start,
          end,
          text,
          concept: choice.concepts[0],
          tokenStart: i,
          tokenEnd: choice.to,
        });
      }
      i = choice.to;
    }
    return { matches, ambiguities };
  }

  analyze(sentences: Sentence[], language: Language): TermAnalysis {
    const matches: Mention[] = [];
    const ambiguities: TermAmbiguity[] = [];
    for (const sentence of sentences) {
      const result = this.match(sentence, language);
      matches.push(...result.matches);
      ambiguities.push(...result.ambiguities);
    }
    matches.sort(compareSpans);
    ambiguities.sort(compareSpans);
    return { matches, ambiguities };
  }
}

export function incompatiblePairs(glossary: Glossary, concepts: Set<string>): [string, string][] {
  const pairs = new Map<string, [string, string]>();
  for (const concept of glossary.concepts) {
    if (!concepts.has(concept.id)) {
      continue;
    }
    for (const other of concept.incompatible) {
      if (!concepts.has(other)) {
        continue;
      }
      const pair = [concept.id, other].sort() as [string, string];
      pairs.set(pair.join('/'), pair);
    }
  }
  return [...pairs.values()];
}
