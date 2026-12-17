# FlightWall Web — Live ADS-B Glass Avionics

Live web companion for the **FlightWall ESP32 Glass-Avionics ADS-B Display**, hosted on GitHub Pages so you can monitor your local airspace and watched tail numbers from any phone, tablet, or desktop browser whenever your physical display isn't nearby.

**Live Site:** [https://asheets1.github.io/flightwall/](https://asheets1.github.io/flightwall/)

---

## Features (Mirrored from the FlightWall Firmware)

- **Glass-Avionics Bento PFD (`PFD`):**
  - Live scrolling **Cockpit Heading Tape** with magenta relative bearing bug.
  - **Aircraft Identity Card** with `CLOSEST #1` / `SELECTED` / `WATCHED` mode indicator, Callsign, Tail/Registration, **Built Year & Aircraft Age (`YYYY · NY`)** with persistent local cache, and ICAO Type badge.
  - **Origin → Destination & Owner/Type Card** with live great-circle route progress bar, **Aircraft Manufacturer & Model (`TYPE`)**, and **Registered Owner / Operator (`OWNR`)**.
  - **Live Aircraft Photograph** (Planespotters.net / ADS-B DB / Airport-Data with click-to-zoom lightbox and category-matched vector blueprint silhouettes).
  - **Telemetry Trio:** Ground Speed + Squawk, Range & Cardinal Bearing, and Pressure/Baro Altitude (`MSL` / `FL`) + Climb/Descent FPM.
- **Interactive MFD Radar Scope (`MAP`):**
  - High-DPI HTML5 Canvas radar with `0.5× / 1× / 2×` range zoom, 1 Hz dead-reckoning interpolation, rotated aircraft chevrons + speed vectors, and clickable Sector Targets list.
- **Global Tail Watchlist (`WCH`):**
  - Pre-configured with default tails (`N1345G`, `N9616Q`, `N726JH`, `N7153W`) and customizable in-browser (`localStorage`).
  - Polls global ADS-B registrations and alerts immediately when a watched aircraft turns on its transponder (`AIRBORNE` or `ON GROUND / XPDR ON`), even outside your local scan radius.
- **System Setup & Display Modes (`SETUP`):**
  - City/Airport geocoding search, Browser GPS, and Auto-IP location (`Frederick, MD` `25 NM` default).
  - Viewport modes: **Responsive Web**, **PFD + Map Split View**, **480×320 Landscape Frame**, and **320×480 Portrait Frame**.
  - Safe cockpit dimmer (`25%–100%` + `DAY`/`NIGHT` toggle) & Fullscreen kiosk mode.
  - Installable as a standalone **PWA** ("Add to Home Screen" on iOS/Android/Desktop).

## Keyboard Shortcuts
- `←` / `→` : Previous / Next aircraft in sector
- `A` : Return to `AUTO CLOSEST #1`
- `P` / `M` / `W` / `S` : Switch to `PFD` / `MAP` / `WATCHLIST` / `SETUP`
- `R` : Poll ADS-B immediately
