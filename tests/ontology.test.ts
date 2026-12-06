/**
 * The matrix ontology follows the first-party namespace rule
 * (`https://linked.cm/ont/{slug}/`), ships its terms as Turtle, and the package's shapes agree
 * with that data under the shape check `linked build` runs. The shapes Turtle `linked build` ships
 * is a graph shape sync accepts: absolute IRIs only, `sh:group` naming the package's groups.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Prefix } from '@_linked/core/utils/Prefix';
import { getRegisteredOntologies, suggestedPrefixes } from '@_linked/core/utils/Package';
import { definedTermsFromTurtle } from '@_linked/core/ontology/hierarchy';
import { checkShapeHierarchy } from '@_linked/core/shapes/checkShapeHierarchy';
import { getAllNodeShapes, getTargetClassId } from '@_linked/core/utils/ShapeClass';
import { packageShapesTurtle } from '@_linked/core/shapes/shapesToTurtle';
import { graphContentToNTriples } from '@_linked/core/sparql/graphQueryToSparql';
import { shacl } from '@_linked/core/ontologies/shacl';
import * as mx from '../src/ontologies/matrix.js';
import '../src/ontologies/index.js';
import '../src/shapes/index.js';
import { packageName } from '../src/package.js';

const NAMESPACE = 'https://linked.cm/ont/matrix/';
const registration = () =>
  getRegisteredOntologies().find((r) => r.packageName === packageName && r.name === 'matrix')!;
const loadData = () => registration().load!() as Promise<string[]>;
const termIris = Object.values(mx)
  .filter((v): v is { id: string } => !!v && typeof (v as { id?: unknown }).id === 'string')
  .map((v) => v.id)
  .filter((iri) => iri.startsWith(NAMESPACE));

describe('matrix ontology', () => {
  it('mints terms under https://linked.cm/ont/matrix/ and exports only terms', () => {
    expect(registration().namespace).toBe(NAMESPACE);
    expect(mx.MatrixRoomBinding.id).toBe(`${NAMESPACE}MatrixRoomBinding`);
    expect(mx.roomId.id).toBe(`${NAMESPACE}roomId`);
    expect(Object.keys(mx).length).toBe(13);
  });

  it('suggests the prefix matrix and registers none', () => {
    expect(suggestedPrefixes()).toContainEqual({
      packageName,
      name: 'matrix',
      namespace: NAMESPACE,
      prefix: 'matrix',
    });
    expect(Prefix.toMap()).not.toHaveProperty('matrix');
  });

  it('suggests its prefix and namespace on the ontology node (vann)', async () => {
    const text = readFileSync(new URL('../src/data/matrix.ttl', import.meta.url), 'utf8');
    const lines = (await graphContentToNTriples({ mediaType: 'text/turtle', text })).split('\n');
    const VANN = 'http://purl.org/vocab/vann/';
    expect(lines).toContain(
      `<${NAMESPACE}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://www.w3.org/2002/07/owl#Ontology> .`
    );
    expect(lines).toContain(`<${NAMESPACE}> <${VANN}preferredNamespacePrefix> "matrix" .`);
    expect(lines).toContain(`<${NAMESPACE}> <${VANN}preferredNamespaceUri> "${NAMESPACE}" .`);
  });

  it('defines every exported term and every class a shape targets in its Turtle data', async () => {
    const defined = await definedTermsFromTurtle(await loadData());
    const targets = [...getAllNodeShapes().values()]
      .map((shape) => getTargetClassId(shape))
      .filter((iri): iri is string => !!iri && iri.startsWith(NAMESPACE));
    expect(targets.length).toBeGreaterThan(0);
    expect([...termIris, ...targets].filter((iri) => !defined.has(iri))).toEqual([]);
  });

  it('passes the shape check', async () => {
    const findings = await checkShapeHierarchy({
      dependencies: { [packageName]: ['@_linked/core', '@_linked/xsd', '@linked.cm/messaging'] },
    });
    expect(
      findings
        .filter((f) => f.shape?.includes('/shape/matrix/'))
        .map((f) => `${f.severity} ${f.kind}: ${f.message}`)
    ).toEqual([]);
  });

  it('ships shapes Turtle that shape sync accepts, each sh:group a group of its data', async () => {
    const text = packageShapesTurtle(packageName);
    expect(text).toBeDefined();
    // Refuses a relative IRI, as shape sync does.
    const nTriples = await graphContentToNTriples({ mediaType: 'text/turtle', text: text! });
    const groups = new Set(
      nTriples
        .split('\n')
        .filter((line) => line.includes(` <${shacl.group.id}> `))
        .map((line) => line.split(' ')[2])
    );
    expect([...groups].sort()).toEqual(
      [mx.bindingGroup, mx.identityGroup, mx.policyGroup].map((g) => `<${g.id}>`).sort()
    );
    const defined = await definedTermsFromTurtle(await loadData());
    expect([...groups].filter((g) => !defined.has(g.slice(1, -1)))).toEqual([]);
  });
});
