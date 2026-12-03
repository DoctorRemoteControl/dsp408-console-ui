# Control surface targets implementation plan

[Approved design](../specs/2026-12-03-mapping-targets.md)

1. Define parameter metadata and extend the profile compiler, surface compiler, JSON schemas, assistant contract and policy keys. Exercise legacy bindings, boolean source validation and selectors.
2. Integrate the catalog into visual editing, preview, live values and runtime capture/write/readback for scalar, PEQ, matrix and dynamics fields. Keep unassigned controls and stale settings from triggering writes.
3. Extend the C50 adapter and staff policies with guarded leaf writes and readback. Test sibling fields, link ownership, area and channel bounds with native fixtures.
4. Verify host-specific adapters and integration tests and export the shared source revision to all four hosts. Commit locally.
