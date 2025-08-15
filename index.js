import express from "express";
import axios from "axios";
import dotenv from "dotenv";
import cors from "cors";
import { GoogleGenerativeAI } from "@google/generative-ai";

dotenv.config();


const app = express();
app.use(express.json());


const allowedOrigins = [
  "http://localhost:3000",
  "https://frontend-testcase-generator-aat7.vercel.app"
];

app.use(cors({
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true
}));




app.get("/", (req, res) => {
  res.send("Backend is running on Vercel ✅");
});


const CLIENT_ID = process.env.GITHUB_CLIENT_ID;
const CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;
const FRONTEND_URL = process.env.FRONTEND_URL;
const PORT = process.env.PORT || 5000;




app.get("/auth/github", (req, res) => {
  const redirectUri = `https://github.com/login/oauth/authorize?client_id=${CLIENT_ID}&redirect_uri="https://frontend-testcase-generator-aat7.vercel.app/auth/callback&scope=repo,user`;
  res.redirect(redirectUri);
});

app.get("/auth/github/callback", async (req, res) => {
  const { code } = req.query;

  try {
    // Exchange code for access token
    const tokenResponse = await axios.post(
      "https://github.com/login/oauth/access_token",
      {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        code: code,
      },
      {
        headers: { Accept: "application/json" },
      }
    );

    const accessToken = tokenResponse.data.access_token;

    if (!accessToken) {
      return res.status(400).json({ error: "Failed to retrieve access token" });
    }
    // Redirect with token (or store in session)

    // Return token as JSON
    res.json({ access_token: accessToken });
    //res.redirect(`${FRONTEND_URL}/dashboard?token=${accessToken}`);
  } catch (err) {
    res.status(500).json({ error: "OAuth failed" });
  }
});

app.get("/github/repos", async (req, res) => {
  const { page = 1 } = req.query;
  const token = req.headers.authorization?.split(" ")[1]; // Bearer <token>

  if (!token) {
    return res.status(401).json({ error: "GitHub access token is required" });
  }

  try {
    const response = await axios.get(
      `https://api.github.com/user/repos?per_page=5&page=${page}`,
      {
        headers: { Authorization: `token ${token}` },
      }
    );

    res.json({
      repos: response.data,
      hasMore: response.data.length === 5,
    });
  } catch (err) {
    console.error("Error fetching repos:", err.message);
    res.status(500).json({ error: "Failed to fetch repos" });
  }
});

/**
 * GET /repos/:owner/:repo/contents
 * List all files & folders in the repo root
 */
app.get("/github/repos/:owner/:repo/contents", async (req, res) => {
  const { owner, repo } = req.params;
  const { path = "" } = req.query; // optional subfolder path
  const token = req.headers.authorization?.split(" ")[1];

  if (!token)
    return res.status(401).json({ error: "GitHub access token is required" });

  try {
    const response = await axios.get(
      `https://api.github.com/repos/${owner}/${repo}/contents/${path}`,
      {
        headers: { Authorization: `token ${token}` },
      }
    );
    res.json(response.data);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Failed to fetch repo contents" });
  }
});

/**
 * GET /repos/:owner/:repo/file
 * Get raw file content
 */

app.get("/github/repos/:owner/:repo/file", async (req, res) => {
  const { owner, repo } = req.params;
  const { path } = req.query;
  const token = req.headers.authorization?.replace("Bearer ", "");

  if (!path) {
    return res.status(400).json({ error: "Missing file path" });
  }

  try {
    const response = await axios.get(
      `https://api.github.com/repos/${owner}/${repo}/contents/${path}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github.v3.raw",
        },
      }
    );

    // response.data will be raw content because of Accept: raw
    res.json({ content: response.data });
  } catch (err) {
    console.error("Error fetching file:", err.response?.data || err.message);
    res.status(500).json({ error: "Failed to fetch file content" });
  }
});

function extractJson(aiText) {
  if (!aiText || typeof aiText !== "string") {
    return '{"testCases":[]}';
  }

  // 1️⃣ Remove Markdown code fences
  let cleaned = aiText.replace(/```json|```/g, "").trim();

  // 2️⃣ Extract first {...} or [...] block
  const match = cleaned.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
  if (!match) return '{"testCases":[]}';
  cleaned = match[0];

  // 3️⃣ Remove trailing commas before } or ]
  cleaned = cleaned.replace(/,\s*([}\]])/g, "$1");

  // 4️⃣ Remove any control characters (invalid JSON)
  cleaned = cleaned.replace(/[\x00-\x1F\x7F]/g, "");

  // 5️⃣ Try parsing & re-stringifying to ensure valid JSON
  try {
    const parsed = JSON.parse(cleaned);
    return JSON.stringify(parsed);
  } catch (e) {
    console.warn("Invalid JSON extracted, returning empty default:", e.message);
    return '{"testCases":[]}';
  }
}


/**
 * POST /api/github/repos/:owner/:repo/generate-testcases
 * Generate test cases for a given file
 */
// Gemini AI setup
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

function fixJsonString(str) {
  return (
    str
      // Replace known constants
      .replace(/Integer\.MAX_VALUE/g, "2147483647")
      .replace(/\bNaN\b/g, "null")
      .replace(/undefined/g, "null")

      // Replace single quotes with double quotes
      .replace(/'/g, '"')

      // Remove trailing commas before } or ]
      .replace(/,\s*([}\]])/g, "$1")

      // Add quotes around unquoted keys
      .replace(/([{,]\s*)([A-Za-z0-9_]+)\s*:/g, '$1"$2":')
  );
}

// Evaluate any math expressions in numeric fields
function evaluateMathExpressions(str) {
  return str.replace(/:\s*([-+*\/ ()0-9]+)/g, (match, expr) => {
    // Check if expr contains only digits, whitespace, and math operators
    if (/^[0-9+\-*/ ().]+$/.test(expr.trim())) {
      try {
        // eslint-disable-next-line no-new-func
        const val = Function(`"use strict"; return (${expr});`)();
        return `: ${val}`;
      } catch {
        // If evaluation fails, keep original
        return match;
      }
    }
    return match;
  });
}

function preprocessAIOutput(text) {
  return (
    text
      .replace(/"Integer\.MAX_VALUE"/g, "2147483647")
      .replace(/"Integer\.MIN_VALUE"/g, "-2147483648")
      .replace(/"n = (\d+)"/g, '{ "n": $1 }') // convert "n = 5000" to { "n": 5000 }
      // Remove trailing commas before } or ]
      .replace(/,\s*([}\]])/g, "$1")
  );
}

// Define normalizeTestCases function above or import it
function normalizeTestCases(testCases) {
  return testCases.map((tc) => {
    let input = tc.input;
    let expectedOutput = tc.expectedOutput;

    if (typeof input === "string") {
      try {
        input = input.toLowerCase().trim();
      } catch {
        const n = Number(input);
        if (!isNaN(n)) input = n;
      }
    }

    if (Array.isArray(input) && input.length === 2) {
      input = input.map((e) => (typeof e === "string" ? Number(e) : e));
    }

    // if (typeof expectedOutput === "string") {
    //   if (expectedOutput.toLowerCase() === "true") expectedOutput = true;
    //   else if (expectedOutput.toLowerCase() === "false") expectedOutput = false;
    //   else {
    //     const n = Number(expectedOutput);
    //     if (!isNaN(n)) expectedOutput = n;
    //   }
    // }

    // If it's string, just trim it
    if (typeof expectedOutput === "string") {
      expectedOutput = expectedOutput.trim();
    } else if (typeof expectedOutput === "object" && expectedOutput !== null) {
      // For structured expectedOutput, e.g. { speak: "...", openUrl: "..." }
      // ensure speak and openUrl are trimmed strings if present
      if (expectedOutput.speak)
        expectedOutput.speak = expectedOutput.speak.trim();
      if (expectedOutput.openUrl)
        expectedOutput.openUrl = expectedOutput.openUrl.trim();
    } else {
      expectedOutput = String(expectedOutput).trim();
    }

    return {
      input,
      expectedOutput,
      description: tc.description || "",
    };
  });
}

//  Generate Test Cases Route
app.post(
  "/github/repos/:owner/:repo/generate-testcases",
  async (req, res) => {
    const { owner, repo } = req.params;
    const { path: filePath } = req.body;
    const token = req.headers.authorization?.replace("Bearer ", "");

    if (!filePath) {
      return res.status(400).json({ error: "Missing file path" });
    }

    try {
      console.log(filePath, "file path received");

      // 1️⃣ Fetch file content from GitHub
      const fileResponse = await axios.get(
        `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github.v3.raw",
          },
        }
      );

      const fileContent = fileResponse.data;

      // 2️⃣ Send to Gemini for test case generation
      const prompt = `
You are a software testing expert.
Generate detailed test cases for the following code:
---
${fileContent}
---

Return ONLY a single JSON object.
Do not include:
- Markdown code fences (\`\`\`)
- Language labels (e.g., json)
- Any explanation or text before or after the JSON

The format must be exactly:

{
  "testCases": [
    { "input": "string", "expectedOutput": "string", "description": "string" }
  ]
}

Rules:
- All values must be plain strings (no special characters unescaped)
- No comments inside the JSON
- Do not include trailing commas
- Output must start with '{' and end with '}'
`;

      console.log("ffdfdfdfd");
      const model = genAI.getGenerativeModel({
        model: "models/gemini-1.5-flash",
      });
      const result = await model.generateContent(prompt);
      const aiOutput = result.response.text();
      console.log("ffdfdfdfd", aiOutput);
      // 4. Extract and parse AI output JSON
      let jsonText = extractJson(aiOutput);
      if (!jsonText) jsonText = '{"testCases":[]}';

      jsonText = fixJsonString(jsonText);
      jsonText = evaluateMathExpressions(jsonText);
      const cleanedText = preprocessAIOutput(jsonText);

      const parsed = JSON.parse(cleanedText);

      parsed.testCases = normalizeTestCases(parsed.testCases || []);

      res.json(parsed);
    } catch (err) {
      console.error("Error generating AI test cases:", err.message);
      res.status(500).json({ error: "Failed to generate test cases" });
    }
  }
);


// Start server
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

// export default app;
