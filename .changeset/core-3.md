---
'@linked.cm/matrix': major
---

Support Linked Core 3. Requires `@_linked/core` ^3.0.0, `@_linked/xsd` ^2.0.0 and
`@linked.cm/messaging` ^0.4.0. 1.x remains for core 2.

Removed:

- `ontologies/matrix.data` (`ns`, `dataFiles`, `loadData`, `_ontologyResource`). Use the terms, or
  `createNameSpace('https://linked.cm/ont/matrix/')` from `@_linked/core/utils/NameSpace`; the data
  is read through `getRegisteredOntologies()`.
- `ontologies/matrix.register`. `ontologies/index` registers the ontology; the package entry and
  `shapes/index` import it.
- `linkedOntology` from the root and `./package` (now `registerOntologies`).
- The package no longer registers the `matrix` prefix. The app's `linked.app.json` lists it;
  `linked prefixes` adds it from the ontology's vann data.

Terms, namespace, term and shape IRIs, the MXID derivation and every other export are unchanged.
Terms are plain `{id}` objects with the same IRIs.
