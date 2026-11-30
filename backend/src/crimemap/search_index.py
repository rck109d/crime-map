"""Address ids and the web map's place-search index, built from the archive.

Every address APD has published an incident at gets a small integer id, which
each row of the site's incident table carries. The search index lists those
addresses so the map's search needs no outside geocoding service:

    streets    each street name, with the house numbers that have incidents,
               where they are, and their ids
    crossings  intersections and other addresses without a house number

Stored column by column, with house numbers and positions as differences from
the entry before (they change little along a street), which compresses about
a fifth smaller than one array per address. The browser rebuilds the rows
(frontend/src/data/search.ts, decodeSearchIndex).
"""

from __future__ import annotations

import re
from collections import Counter

# "3393 PEACHTREE RD NE" -> house number and street name.
HOUSE_NUMBER = re.compile(r"^(\d{1,7})\s+(\S.*)$")
# Placeholders APD uses when it has no address. They share id 0, "no address".
NOT_AN_ADDRESS = {"", "N/A", "NA", "UNKNOWN", "NONE"}
NO_ADDRESS_ID = 0
# 2: column-wise, with differences (see the module docstring).
SEARCH_FORMAT = 2


def clean_address(address: str) -> str:
    """Collapse the stray double spaces that appear in the source."""
    return " ".join(address.split())


class AddressIds:
    """Address ids, handed out 1, 2, 3, ... as addresses are first seen; 0 for placeholders.

    Fed the archive oldest first, an address's id depends only on the rows
    before it, so the daily refresh (which only touches recent months) leaves
    the ids, and with them every older year's points file, unchanged; browsers
    then keep those files cached. Also counts each address's incidents.
    """

    LIMIT = 1 << 24  # the points format stores ids in 24 bits

    def __init__(self) -> None:
        self.ids: dict[str, int] = {}
        self.counts: Counter[str] = Counter()
        self._next = 1

    def id(self, address: str) -> int:
        self.counts[address] += 1
        found = self.ids.get(address)
        if found is None:
            if address.upper() in NOT_AN_ADDRESS:
                found = NO_ADDRESS_ID
            else:
                found = self._next
                if found >= self.LIMIT:
                    raise SystemExit("address ids outgrew their 24-bit column; widen the format")
                self._next += 1
            self.ids[address] = found
        return found


def build_search_index(places: dict[str, tuple[int, int, int]], counts: Counter[str]) -> dict:
    """`places` maps an address to (id, x, y): its id and current map position."""
    streets: dict[str, list[tuple[int, int, int, int, int]]] = {}
    crossings: list[list] = []
    for address in sorted(places):
        address_id, x, y = places[address]
        count = counts[address]
        match = HOUSE_NUMBER.match(address)
        if match:
            streets.setdefault(match.group(2), []).append(
                (int(match.group(1)), x, y, count, address_id)
            )
        else:
            crossings.append([address, x, y, count, address_id])

    street_list = []
    for name, addresses in streets.items():
        addresses.sort()
        numbers, xs, ys, counts_, ids = (list(column) for column in zip(*addresses, strict=True))
        street_list.append(
            {
                "n": name,
                "c": sum(counts_),
                # Sorted by house number; h, x and y as differences from the address before.
                "h": deltas(numbers),
                "x": deltas(xs),
                "y": deltas(ys),
                "k": counts_,
                "i": ids,
            }
        )
    street_list.sort(key=lambda s: (-s["c"], s["n"]))
    crossings.sort(key=lambda c: (-c[3], c[0]))
    return {
        "version": SEARCH_FORMAT,
        "streets": street_list,
        "crossings": {
            "t": [c[0] for c in crossings],
            "x": [c[1] for c in crossings],
            "y": [c[2] for c in crossings],
            "k": [c[3] for c in crossings],
            "i": [c[4] for c in crossings],
        },
    }


def deltas(values: list[int]) -> list[int]:
    """Each value minus the one before it (the first as is)."""
    return [v - (values[i - 1] if i else 0) for i, v in enumerate(values)]
