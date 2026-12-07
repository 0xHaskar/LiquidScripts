**XrayTap** is a module for the LiquidBounce Script API that bypasses Anti-Xray Engine Mode 2 (reveal radius ≥ 2).

How it works: The script scans for air blocks, targets adjacent solid blocks, and sends `START_DESTROY_BLOCK` packets. When the server reveals the hidden blocks, the script intercepts the `ClientboundBlockUpdatePacket` and alerts you in chat based on your selected ore list. It features multiple speed profiles and full stats tracking.

⚠️ **Disclaimer:**
```
This script was developed using artificial intelligence (AI). 
The code has been tested and debugged.
```
