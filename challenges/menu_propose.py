import json
import sys

request = json.load(sys.stdin)
i = request["attempt"]
point = json.loads(request["parent"]["candidate"])
axis = (i - 1) % 2
point[axis] = (point[axis] + (11 if i % 4 < 2 else -13) * ((i + 3) // 4) - 1) % 100 + 1
print(json.dumps({"candidate": json.dumps(point) + "\n", "hypothesis": f"Test radius {point[0]}% with {point[1]}% global proposals."}))
