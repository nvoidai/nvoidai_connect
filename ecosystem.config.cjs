module.exports = {
  apps: [{
    name: "nvoidai-connect",
    cwd: "/opt/nvoidai/frontend/mcp.nvoidai.com",
    script: "node",
    args: "dist/index.js",
    instances: 1,
    exec_mode: "fork",
    autorestart: true,
    watch: false,
    max_memory_restart: "512M",
    time: true,
    env: {
      NODE_ENV: "production",
      PORT: 3200,
      HOST: "127.0.0.1",
      PUBLIC_BASE_URL: "https://mcp.nvoidai.com",
      TRUST_PROXY: "1",
    },
  }],
};
