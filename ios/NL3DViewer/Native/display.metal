#include <metal_stdlib>
using namespace metal;

struct VertexIn {
    packed_float3 position;
    packed_float3 normal;
    packed_float2 uv;
    packed_float4 linearColor;
};

struct DrawUniforms {
    float4x4 viewProj;
    float4x4 model;
    float4 cameraPos;
    float4 lightDir0;
    float4 lightDir1;
    float4 lightDir2;
    float4 sectionPlane;
    float4 baseColorLinear;
    float4 emissiveAndShininess;
    float4 specularAndRoughness;
    float4 pbrParams;   // x: metallic, y: alphaCutoff, z: shadingModel, w: hasBaseTex
    uint4  flags;       // x: doubleSided, y: sectionEnabled, z: reserved, w: reserved
};

struct VertexOut {
    float4 position [[position]];
    float3 worldPos;
    float3 worldNormal;
    float2 uv;
    float4 linearColor;
};

vertex VertexOut model3dVertex(
    device const VertexIn *vertices [[buffer(0)]],
    constant DrawUniforms &u [[buffer(1)]],
    uint vid [[vertex_id]]
) {
    VertexIn v = vertices[vid];
    float4 worldPos = u.model * float4(float3(v.position), 1.0);
    float4 clip = u.viewProj * worldPos;
    // Map OpenGL clip-space Z [-w, w] into Metal [0, w].
    clip.z = (clip.z + clip.w) * 0.5;

    float3x3 normalMat = float3x3(u.model[0].xyz, u.model[1].xyz, u.model[2].xyz);
    VertexOut out;
    out.position = clip;
    out.worldPos = worldPos.xyz;
    out.worldNormal = normalize(normalMat * float3(v.normal));
    out.uv = float2(v.uv);
    out.linearColor = float4(v.linearColor);
    return out;
}

static float distributionGGX(float NdotH, float roughness) {
    float a = roughness * roughness;
    float a2 = a * a;
    float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
    return a2 / max(3.14159265 * denom * denom, 1e-5);
}

static float geometrySmith(float NdotV, float NdotL, float roughness) {
    float r = roughness + 1.0;
    float k = (r * r) / 8.0;
    float gv = NdotV / max(NdotV * (1.0 - k) + k, 1e-5);
    float gl = NdotL / max(NdotL * (1.0 - k) + k, 1e-5);
    return gv * gl;
}

fragment float4 model3dFragment(
    VertexOut in [[stage_in]],
    bool frontFacing [[front_facing]],
    constant DrawUniforms &u [[buffer(1)]],
    texture2d<float> baseTex [[texture(0)]],
    sampler baseSampler [[sampler(0)]]
) {
    if (u.flags.y != 0 && dot(in.worldPos, u.sectionPlane.xyz) > u.sectionPlane.w) {
        discard_fragment();
    }

    float4 albedo = u.baseColorLinear * in.linearColor;
    if (u.pbrParams.w > 0.5) {
        albedo *= baseTex.sample(baseSampler, in.uv);
    }
    if (u.pbrParams.y > 0.0 && albedo.a < u.pbrParams.y) {
        discard_fragment();
    }

    if (u.pbrParams.z > 1.5) {
        // Unlit shading model
        return float4(albedo.rgb + u.emissiveAndShininess.xyz, albedo.a);
    }

    float3 N = normalize(in.worldNormal);
    if (!frontFacing && u.flags.x != 0) {
        N = -N;
    }
    float3 V = normalize(u.cameraPos.xyz - in.worldPos);
    float NdotV = max(dot(N, V), 0.001);

    float3 lightDirs[3] = {
        normalize(u.lightDir0.xyz),
        normalize(u.lightDir1.xyz),
        normalize(u.lightDir2.xyz)
    };
    float lightIntensities[3] = { 0.85, 0.35, 0.22 };

    float3 lit = float3(0.0);
    if (u.pbrParams.z > 0.5) {
        // Physical PBR (metallic-roughness)
        float metallic = clamp(u.pbrParams.x, 0.0, 1.0);
        float roughness = clamp(u.specularAndRoughness.w, 0.04, 1.0);
        float3 F0 = mix(float3(0.04), albedo.rgb, metallic);
        // Hemisphere studio ambient
        float hemi = N.y * 0.5 + 0.5;
        float3 ambient = mix(float3(0.16, 0.18, 0.22), float3(0.32, 0.34, 0.38), hemi) * albedo.rgb * (1.0 - metallic * 0.45);
        lit += ambient;
        for (int i = 0; i < 3; ++i) {
            float3 L = lightDirs[i];
            float NdotL = max(dot(N, L), 0.0);
            if (NdotL <= 0.0) continue;
            float3 H = normalize(V + L);
            float NdotH = max(dot(N, H), 0.0);
            float HdotV = max(dot(H, V), 0.0);
            float D = distributionGGX(NdotH, roughness);
            float G = geometrySmith(NdotV, NdotL, roughness);
            float3 F = F0 + (1.0 - F0) * pow(1.0 - HdotV, 5.0);
            float3 spec = (D * G * F) / max(4.0 * NdotV * NdotL, 1e-4);
            float3 kD = (1.0 - F) * (1.0 - metallic);
            lit += (kD * albedo.rgb / 3.14159265 + spec) * (lightIntensities[i] * 2.4) * NdotL;
        }
    } else {
        // Blinn-Phong CAD studio shading
        float shininess = max(u.emissiveAndShininess.w, 1.0);
        float hemi = N.y * 0.5 + 0.5;
        lit += mix(float3(0.22, 0.24, 0.28), float3(0.36, 0.38, 0.42), hemi) * albedo.rgb;
        for (int i = 0; i < 3; ++i) {
            float3 L = lightDirs[i];
            float NdotL = max(dot(N, L), 0.0);
            if (NdotL <= 0.0) continue;
            float3 H = normalize(V + L);
            float spec = pow(max(dot(N, H), 0.0), shininess);
            lit += (albedo.rgb * NdotL + u.specularAndRoughness.xyz * spec) * lightIntensities[i];
        }
    }

    lit += u.emissiveAndShininess.xyz;
    // Soft highlight roll-off to preserve detail on bright specular CAD facets.
    lit = lit / (1.0 + max(lit - 1.0, float3(0.0)));
    return float4(clamp(lit, 0.0, 1.0), albedo.a);
}
