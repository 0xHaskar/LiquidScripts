<p align="center">
      <img src="https://liquidbounce.net/_image.webp?href=https%3A%2F%2Fcdn.liquidbounce.net%2Fmarketplace%2Fscreenshots%2F943%2FH5G8E_e3Lzku.jpg&w=1280&h=720&f=webp&fit=cover" alt="Project Logo" width="726">
</p>

**XrayTap** is a module for the LiquidBounce [Script API](https://liquidbounce.net/docs/script-api/getting-started) that bypasses Anti-Xray Engine Mode 2 (reveal radius ≥ 2).

How it works: The script scans for air blocks, targets adjacent solid blocks, and sends `START_DESTROY_BLOCK` packets. When the server reveals the hidden blocks, the script intercepts the `ClientboundBlockUpdatePacket` and alerts you in chat based on your selected ore list. It features multiple speed profiles and full stats tracking.

⚠️ **Disclaimer:**
```
This script was developed using artificial intelligence (AI). 
The code has been tested and debugged.
```
