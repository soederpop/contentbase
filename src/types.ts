import type { z } from "zod";
import type { Root } from "mdast";
import type { AstQuery } from "./ast-query";

// ─── Fundamental types ───

/** The raw item stored in Collection.items before a Document is created */
export interface CollectionItem {
  raw: string;
  content: string;
  meta: Record<string, unknown>;
  path: string;
  createdAt: Date;
  updatedAt: Date;
  size: number;
}

// ─── Storage adapter ───

/** File metadata returned by stat and listFiles */
export interface FileStat {
  createdAt: Date;
  updatedAt: Date;
  size: number;
}

/** A file entry returned from listFiles — key plus pre-fetched stat */
export interface FileEntry {
  key: string;
  stat: FileStat;
}

/**
 * Abstracts file system operations so Collections can run on top of
 * any storage backend (local disk, Cloudflare R2, S3, etc.).
 *
 * Implement this interface and pass it as `adapter` in CollectionOptions.
 */
export interface StorageAdapter {
  /** List all file keys under rootPath whose names match the extension pattern.
   *  Returns key + pre-fetched stat so load() avoids per-file round-trips. */
  listFiles(rootPath: string, match: RegExp): Promise<FileEntry[]>;

  /** Read file content as a UTF-8 string */
  readFile(key: string): Promise<string>;

  /** Fetch metadata for a single key */
  stat(key: string): Promise<FileStat>;

  /** Write content to key, creating any parent directories/prefixes as needed */
  writeFile(key: string, content: string): Promise<void>;

  /** Delete the file at key (silently succeeds if the key does not exist) */
  deleteFile(key: string): Promise<void>;

  /** Join a root and path segments into a full key (e.g. path.resolve for local FS) */
  join(root: string, ...parts: string[]): string;

  /** Strip the root prefix from a full key to get a relative key */
  relative(root: string, key: string): string;

  /** Return the file extension including the leading dot (e.g. ".md") */
  extname(key: string): string;
}

/** Options when constructing a Collection */
export interface CollectionOptions {
  rootPath: string;
  extensions?: string[];
  name?: string;
  /** When true (default), load() looks for a models.{ts,js,mjs} in rootPath and auto-registers exported model definitions. */
  autoDiscover?: boolean;
  /** Optional custom module loader for models.ts discovery. When provided, used instead of native import(). Enables VM-based loading in compiled binaries where node_modules aren't available. */
  moduleLoader?: (filePath: string) => Record<string, any> | Promise<Record<string, any>>;
  /**
   * Storage adapter for file system operations.
   * Defaults to NodeStorageAdapter (local disk via fs/promises).
   * Swap in a custom adapter to use Cloudflare R2, S3, or any other backend.
   */
  adapter?: StorageAdapter;
}

// ─── Section system ───

/**
 * A section definition declares how to extract structured data from
 * a heading-based section of a document.
 */
export interface SectionDefinition<T = unknown> {
  /** The heading text to find in the document */
  heading: string;
  /** Alternative heading texts to try if the primary heading is not found */
  alternatives?: string[];
  /** Extract structured data from the section's AST query */
  extract: (query: AstQuery) => T;
  /** Optional Zod schema to validate the extracted value */
  schema?: z.ZodType<T>;
}

// ─── Relationship system ───

export interface HasManyDefinition<
  TTarget extends ModelDefinition<any, any, any, any, any> = any,
> {
  type: "hasMany";
  target: () => TTarget;
  /** Extract children from sub-headings under this heading in the parent document */
  heading?: string;
  /** Find children by querying for target documents where meta[foreignKey] matches this document's slug */
  foreignKey?: string;
  /**
   * The value the children hold in their foreign key, when it is not this
   * document's slug or id. Use it when the parent's file name is not its
   * key, for example a parent stored as `projects/<slug>/overview.md`.
   */
  localKey?: (doc: DocumentRef) => string;
  meta?: (self: any) => Record<string, unknown>;
  id?: (slug: string) => string;
}

export interface BelongsToDefinition<
  TTarget extends ModelDefinition<any, any, any, any, any> = any,
> {
  type: "belongsTo";
  target: () => TTarget;
  /**
   * The id fragment of the parent, without the target prefix. An array is a
   * list of candidates: the first one that names a document wins.
   */
  foreignKey: (doc: DocumentRef) => string | string[];
}

export type RelationshipDefinition<
  TTarget extends ModelDefinition<any, any, any, any, any> = any,
> = HasManyDefinition<TTarget> | BelongsToDefinition<TTarget>;

/** A minimal document reference for relationship foreign key functions */
export interface DocumentRef {
  id: string;
  meta: Record<string, unknown>;
}

// ─── Model Definition (the config object) ───

/**
 * ModelDefinition is the static config object produced by defineModel().
 * It carries all type parameters needed to fully type a model instance.
 *
 * TName - string literal type for the model name
 * TMeta - the Zod schema type for frontmatter metadata
 * TSections - record of section definitions
 * TRelationships - record of relationship definitions
 * TComputed - record of computed property functions
 */
export interface ModelDefinition<
  TName extends string = string,
  TMeta extends z.ZodType = z.ZodType,
  TSections extends Record<string, SectionDefinition<any>> = Record<
    string,
    never
  >,
  TRelationships extends Record<string, RelationshipDefinition<any>> = Record<
    string,
    never
  >,
  TComputed extends Record<string, (self: any) => any> = Record<
    string,
    never
  >,
> {
  readonly name: TName;
  prefix: string;
  meta: TMeta;
  sections: TSections;
  relationships: TRelationships;
  computed: TComputed;
  /** Human-readable description of this model, auto-generated if not provided */
  description: string;
  /** Named scopes — reusable query presets */
  scopes: Record<string, (query: any) => any>;
  match?: (doc: DocumentRef) => boolean;
  defaults?: Partial<z.input<TMeta>>;
  pattern?: string | string[];
  /** Glob patterns or RegExp to exclude matching pathIds from queries, listings, and TOC */
  exclude?: (string | RegExp)[];
  /** When true, documents are not required to have an H1 title */
  titleOptional?: boolean;
  /** Lifecycle hooks — see ModelHooks. */
  hooks?: ModelHooks<
    ModelDefinition<TName, TMeta, TSections, TRelationships, TComputed>
  >;

  /** The inferred Zod schema for convenience (same as meta) */
  schema: TMeta;
}

/**
 * Lifecycle hooks defined on a model. All hooks are optional and may be async;
 * mutating `instance.document.meta` inside a hook is picked up when frontmatter
 * is re-serialized on save, and on the next validate() call.
 *
 *   - `beforeSave`  — runs before instance.save() writes to disk. Throw to cancel.
 *   - `afterSave`   — runs after a successful write. Errors propagate to the caller.
 *   - `onValidationError` — runs when validate() finds errors. Mutate meta to fix;
 *                     validate() re-runs once after the hook returns.
 */
export interface ModelHooks<
  TDef extends ModelDefinition<any, any, any, any, any> = any,
> {
  beforeSave?: (instance: InferModelInstance<TDef>) => void | Promise<void>;
  afterSave?: (instance: InferModelInstance<TDef>) => void | Promise<void>;
  onValidationError?: (
    instance: InferModelInstance<TDef>,
    errors: import("zod").ZodIssue[],
  ) => void | Promise<void>;
}

// ─── Model Instance (the runtime object) ───

/**
 * InferModelInstance takes a ModelDefinition and produces the shape
 * of the runtime model instance.
 */
export type InferModelInstance<
  TDef extends ModelDefinition<any, any, any, any, any>,
> =
  TDef extends ModelDefinition<
    infer _TName,
    infer TMeta,
    infer TSections,
    infer TRelationships,
    infer TComputed
  >
    ? {
        // Core properties
        readonly id: string;
        readonly title: string;
        readonly slug: string;
        readonly document: import("./document.js").Document;
        readonly collection: import("./collection.js").Collection;

        // File metadata
        readonly createdAt: Date | undefined;
        readonly updatedAt: Date | undefined;
        readonly size: number | undefined;

        // Typed meta from Zod schema
        readonly meta: z.infer<TMeta>;

        // Sections: each key maps to the return type of its extract function
        readonly sections: {
          readonly [K in keyof TSections]: TSections[K] extends SectionDefinition<
            infer U
          >
            ? U
            : never;
        };

        // Relationships: each key becomes an accessor object
        readonly relationships: {
          [K in keyof TRelationships]: TRelationships[K] extends HasManyDefinition<
            infer TTarget
          >
            ? HasManyAccessor<TTarget>
            : TRelationships[K] extends BelongsToDefinition<infer TTarget>
              ? BelongsToAccessor<TTarget>
              : never;
        };

        // Computed: each key maps to the return type of the computed function
        readonly computed: {
          readonly [K in keyof TComputed]: TComputed[K] extends (
            self: any,
          ) => infer R
            ? R
            : never;
        };

        // Validation
        validate(): Promise<ValidationResult>;
        readonly errors: Map<string, import("zod").ZodIssue>;
        readonly hasErrors: boolean;

        // Serialization
        toJSON(options?: SerializeOptions): Record<string, unknown>;

        // Actions
        runAction(
          name: string,
          options?: Record<string, unknown>,
        ): Promise<unknown>;

        // Persistence
        save(options?: SaveOptions): Promise<void>;
      }
    : never;

export interface HasManyAccessor<
  TTarget extends ModelDefinition<any, any, any, any, any>,
> {
  fetchAll(): InferModelInstance<TTarget>[];
  first(): InferModelInstance<TTarget> | undefined;
  last(): InferModelInstance<TTarget> | undefined;
  create(): Promise<InferModelInstance<TTarget>[]>;
}

export interface BelongsToAccessor<
  TTarget extends ModelDefinition<any, any, any, any, any>,
> {
  fetch(): InferModelInstance<TTarget>;
}

export interface ValidationResult {
  valid: boolean;
  errors: import("zod").ZodIssue[];
}

export interface SerializeOptions {
  related?: string[];
  sections?: string[];
  computed?: string[];
}

export interface SaveOptions {
  normalize?: boolean;
  extension?: string;
}

/** Factory function type used to break circular dependency between model-instance and relationships */
export type ModelInstanceFactory = (
  doc: import("./document.js").Document,
  definition: ModelDefinition<any, any, any, any, any>,
  collection: import("./collection.js").Collection,
) => any;
