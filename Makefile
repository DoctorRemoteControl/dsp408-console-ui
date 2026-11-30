.PHONY: test test-browser test-mcp

test:
	python3 tests/test_export.py
	python3 tests/test_assistant_service.py
	python3 tests/test_credential_store.py
	node --experimental-default-type=module --test tests/*.mjs

test-browser:
	node --test tests/*.cjs

# Run from the assistant virtual environment with the optional MCP SDK and Python DSP host.
test-mcp:
	python3 -m unittest discover -s tests -p 'test_assistant_mcp.py'
