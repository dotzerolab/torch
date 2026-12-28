// `pnpm import:schema-check`: holds what the import asks Linear for against the schema Linear publishes today. It downloads
// that one public file (no key, no call to Linear's API) and says where our reduced copy no longer agrees with it, and
// which of our queries the published schema would refuse. Run by hand before a real import; never in CI.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The schema as Linear publishes it in its public SDK repository. A constant: nothing changes where this reads from. */
export const PUBLIC_SCHEMA_URL =
  'https://raw.githubusercontent.com/linear/linear/master/packages/sdk/src/schema.graphql';

// `graphql` is a development dependency of the server, which is also where the queries live.
const fromServer = createRequire(new URL('../apps/server/package.json', import.meta.url));
const graphql = (await import(
  pathToFileURL(fromServer.resolve('graphql')).href
)) as typeof import('../apps/server/node_modules/graphql/index.js');
const {
  buildSchema,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  parse,
  validate,
} = graphql;

type Schema = ReturnType<typeof buildSchema>;
type Type = Parameters<typeof getNamedType>[0];

/** `[Team!]!` as `[Team]`: the name and the lists, without what may be null. */
const shape = (type: Type): string => {
  if (!type) return '?';
  if (isNonNullType(type)) return shape(type.ofType);
  if (isListType(type)) return `[${shape(type.ofType)}]`;
  return String(type);
};

/**
 * Every way the published schema no longer offers what the reduced copy promises: a type, field, argument or value that is
 * gone, a different type, a field that may now be empty where we count on it, an argument that is now required.
 */
export function differences(subset: Schema, published: Schema): string[] {
  const found: string[] = [];
  for (const [name, ours] of Object.entries(subset.getTypeMap())) {
    if (name.startsWith('__')) continue;
    const theirs = published.getType(name);
    if (!theirs) {
      found.push(`type ${name} is gone`);
      continue;
    }
    if (ours.constructor !== theirs.constructor) {
      found.push(`type ${name} is another kind of type now`);
      continue;
    }
    if (isEnumType(ours) && isEnumType(theirs)) {
      const known = new Set(theirs.getValues().map((v) => v.name));
      for (const value of ours.getValues())
        if (!known.has(value.name)) found.push(`value ${name}.${value.name} is gone`);
      continue;
    }
    if (isInputObjectType(ours) && isInputObjectType(theirs)) {
      const fields = theirs.getFields();
      for (const field of Object.values(ours.getFields())) {
        const other = fields[field.name];
        if (!other) found.push(`input field ${name}.${field.name} is gone`);
        else if (shape(field.type) !== shape(other.type))
          found.push(`input field ${name}.${field.name} is ${shape(other.type)} now`);
      }
      continue;
    }
    if (!(isObjectType(ours) || isInterfaceType(ours))) continue;
    if (!(isObjectType(theirs) || isInterfaceType(theirs))) continue;
    const fields = theirs.getFields();
    for (const field of Object.values(ours.getFields())) {
      const other = fields[field.name];
      const at = `${name}.${field.name}`;
      if (!other) {
        found.push(`field ${at} is gone`);
        continue;
      }
      if (shape(field.type) !== shape(other.type))
        found.push(`field ${at} is ${shape(other.type)} now, not ${shape(field.type)}`);
      else if (isNonNullType(field.type) && !isNonNullType(other.type))
        found.push(`field ${at} may be empty now`);
      for (const arg of field.args) {
        const theirArg = other.args.find((a) => a.name === arg.name);
        if (!theirArg) found.push(`argument ${at}(${arg.name}) is gone`);
        else if (shape(arg.type) !== shape(theirArg.type))
          found.push(`argument ${at}(${arg.name}) is ${shape(theirArg.type)} now`);
      }
      for (const arg of other.args)
        if (
          isNonNullType(arg.type) &&
          arg.defaultValue === undefined &&
          !field.args.some((a) => a.name === arg.name)
        )
          found.push(`argument ${at}(${arg.name}) is required now`);
    }
  }
  return found;
}

/** What the published schema says about each of our queries; an empty list is a query it accepts. */
export function refused(published: Schema, documents: Record<string, string>): string[] {
  return Object.entries(documents).flatMap(([name, document]) =>
    validate(published, parse(document)).map((error) => `query ${name}: ${error.message}`),
  );
}

export { buildSchema };

async function main(): Promise<void> {
  const { QUERIES } = await import('../apps/server/src/import/linear/queries.ts');
  const subset = buildSchema(
    await readFile(
      new URL('../apps/server/src/import/linear/schema-subset.graphql', import.meta.url),
      'utf8',
    ),
  );
  const response = await fetch(PUBLIC_SCHEMA_URL, { redirect: 'error' });
  if (!response.ok) throw new Error(`the public schema could not be read (${response.status})`);
  // The published file is read as it is: a directive it declares twice is its business, not ours.
  const published = buildSchema(await response.text(), { assumeValidSDL: true });
  const documents = Object.fromEntries(
    Object.entries(QUERIES).map(([name, query]) => [name, query.document]),
  );
  const problems = [...differences(subset, published), ...refused(published, documents)];
  for (const problem of problems) console.error(problem);
  console.info(
    problems.length === 0
      ? `no difference: ${Object.keys(documents).length} queries accepted`
      : `${problems.length} differences`,
  );
  process.exitCode = problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
