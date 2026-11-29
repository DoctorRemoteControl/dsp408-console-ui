.PHONY: test test-browser

test:
	python3 tests/test_export.py
	node --experimental-default-type=module --test tests/*.mjs

test-browser:
	node --test tests/*.cjs
