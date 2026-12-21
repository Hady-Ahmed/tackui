"""Local, non-agno toolkits (the platform's own integrations).

Each module in this package subclasses ``agno.tools.Toolkit`` exactly like the
toolkits agno ships. ``discovery.py`` scans this package BEFORE ``agno.tools``
(so a local toolkit can own a stale stock toolkit's function set under the
same slug) and derives the same credential contract from the source — so
keep the agno idiom:

    self.<arg> = <arg> or getenv("SOMETHING_KEY")

The module leaf is the provider slug (``toolkits/etsy.py`` -> ``etsy``), so
dep keys stay ``etsy_keystring`` / ``etsy_shared_secret`` rather than
``toolkits.etsy_*``. A class that sets ``connection_provider`` takes its
credentials from a platform-managed connection (OAuth) instead of per-run
keys typed by the member; the discovery scan carries that marker into the
catalog payload and the run gate.
"""
