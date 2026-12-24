// The cost Linear puts on a query, as its documentation gives the rule: a property costs 0.1, an object 1, and a
// connection multiplies what is inside `nodes` by its `first` (50 when not given); the sum is rounded up. Linear
// refuses any query above 10,000 points. The paging block (`pageInfo`) is counted once.
import {
  type ArgumentNode,
  type DocumentNode,
  type GraphQLCompositeType,
  type GraphQLSchema,
  getNamedType,
  isCompositeType,
  Kind,
  parse,
  type SelectionSetNode,
} from 'graphql';

const DEFAULT_FIRST = 50;

export function estimateComplexity(
  schema: GraphQLSchema,
  document: string | DocumentNode,
  variables: Record<string, unknown> = {},
): number {
  const parsed = typeof document === 'string' ? parse(document) : document;
  const operation = parsed.definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (!operation || operation.kind !== Kind.OPERATION_DEFINITION) throw new Error('no operation');
  const root = schema.getQueryType();
  if (!root) throw new Error('no query type');
  return Math.ceil(cost(operation.selectionSet, root, variables));
}

function cost(
  set: SelectionSetNode,
  parent: GraphQLCompositeType,
  variables: Record<string, unknown>,
): number {
  let total = 0;
  for (const selection of set.selections) {
    if (selection.kind !== Kind.FIELD) throw new Error('fragments are not used in our documents');
    if (selection.name.value === '__typename') continue;
    const fields = 'getFields' in parent ? parent.getFields() : {};
    const field = fields[selection.name.value];
    if (!field) throw new Error(`${parent.name} has no field ${selection.name.value}`);
    const named = getNamedType(field.type);
    if (!selection.selectionSet || !isCompositeType(named)) {
      total += 0.1;
      continue;
    }
    if (!named.name.endsWith('Connection')) {
      total += 1 + cost(selection.selectionSet, named, variables);
      continue;
    }
    const first = pageSizeOf(selection.arguments ?? [], variables);
    let connection = 1;
    for (const child of selection.selectionSet.selections) {
      const one = cost({ kind: Kind.SELECTION_SET, selections: [child] }, named, variables);
      const multiplied =
        child.kind === Kind.FIELD && (child.name.value === 'nodes' || child.name.value === 'edges');
      connection += multiplied ? first * one : one;
    }
    total += connection;
  }
  return total;
}

function pageSizeOf(args: readonly ArgumentNode[], variables: Record<string, unknown>): number {
  for (const arg of args) {
    if (arg.name.value !== 'first' && arg.name.value !== 'last') continue;
    if (arg.value.kind === Kind.VARIABLE) {
      const given = variables[arg.value.name.value];
      return typeof given === 'number' ? given : DEFAULT_FIRST;
    }
    if (arg.value.kind === Kind.INT) return Number(arg.value.value);
  }
  return DEFAULT_FIRST;
}
