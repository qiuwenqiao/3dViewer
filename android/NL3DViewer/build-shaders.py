"""Emit validated OpenGL ES 3.0 shaders matching the shared Rust Model3dVertex / Material ABI."""
import argparse
import pathlib

VERTEX_SHADER = """#version 300 es
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;
layout(location = 3) in vec4 aLinearColor;

uniform mat4 uViewProj;
uniform mat4 uModel;

out vec3 vWorldPos;
out vec3 vWorldNormal;
out vec2 vUv;
out vec4 vLinearColor;

void main() {
    vec4 worldPos = uModel * vec4(aPosition, 1.0);
    gl_Position = uViewProj * worldPos;
    vWorldPos = worldPos.xyz;
    mat3 m3 = mat3(uModel);
    float det = determinant(m3);
    mat3 normalMat = abs(det) > 1e-12 ? transpose(inverse(m3)) : m3;
    vWorldNormal = normalize(normalMat * aNormal);
    vUv = aUv;
    vLinearColor = aLinearColor;
}
"""

FRAGMENT_SHADER = """#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vWorldNormal;
in vec2 vUv;
in vec4 vLinearColor;

uniform vec3 uCameraPos;
uniform vec3 uLightDir0;
uniform vec3 uLightDir1;
uniform vec3 uLightDir2;
uniform vec4 uSectionPlane;
uniform int  uSectionEnabled;

uniform vec4 uBaseColorLinear;
uniform vec3 uEmissiveLinear;
uniform vec3 uSpecularLinear;
uniform float uMetallic;
uniform float uRoughness;
uniform float uShininess;
uniform float uAlphaCutoff;
uniform int  uShadingModel;
uniform int  uDoubleSided;
uniform int  uHasBaseTex;
uniform sampler2D uBaseTex;

out vec4 fragColor;

vec3 linearToSrgb(vec3 c) {
    vec3 clamped = clamp(c, 0.0, 1.0);
    vec3 low = clamped * 12.92;
    vec3 high = 1.055 * pow(clamped, vec3(1.0 / 2.4)) - 0.055;
    return mix(low, high, step(vec3(0.0031308), clamped));
}

float distributionGGX(float NdotH, float roughness) {
    float a = roughness * roughness;
    float a2 = a * a;
    float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
    return a2 / max(3.14159265 * denom * denom, 1e-5);
}

float geometrySmith(float NdotV, float NdotL, float roughness) {
    float r = roughness + 1.0;
    float k = (r * r) / 8.0;
    float gv = NdotV / max(NdotV * (1.0 - k) + k, 1e-5);
    float gl = NdotL / max(NdotL * (1.0 - k) + k, 1e-5);
    return gv * gl;
}

void main() {
    if (uSectionEnabled != 0 && dot(vWorldPos, uSectionPlane.xyz) > uSectionPlane.w) {
        discard;
    }

    vec4 albedo = uBaseColorLinear * vLinearColor;
    if (uHasBaseTex != 0) {
        albedo *= texture(uBaseTex, vUv);
    }
    if (uAlphaCutoff > 0.0 && albedo.a < uAlphaCutoff) {
        discard;
    }

    if (uShadingModel == 2) {
        vec3 col = linearToSrgb(albedo.rgb + uEmissiveLinear);
        fragColor = vec4(col, albedo.a);
        return;
    }

    vec3 N = normalize(vWorldNormal);
    if (!gl_FrontFacing && uDoubleSided != 0) {
        N = -N;
    }
    vec3 V = normalize(uCameraPos - vWorldPos);
    float NdotV = max(dot(N, V), 0.001);

    vec3 lightDirs[3];
    lightDirs[0] = normalize(uLightDir0);
    lightDirs[1] = normalize(uLightDir1);
    lightDirs[2] = normalize(uLightDir2);
    float lightIntensities[3];
    lightIntensities[0] = 0.85;
    lightIntensities[1] = 0.35;
    lightIntensities[2] = 0.22;

    vec3 lit = vec3(0.0);
    if (uShadingModel == 1) {
        float metallic = clamp(uMetallic, 0.0, 1.0);
        float roughness = clamp(uRoughness, 0.04, 1.0);
        vec3 F0 = mix(vec3(0.04), albedo.rgb, metallic);
        float hemi = N.y * 0.5 + 0.5;
        lit += mix(vec3(0.16, 0.18, 0.22), vec3(0.32, 0.34, 0.38), hemi) * albedo.rgb * (1.0 - metallic * 0.45);
        for (int i = 0; i < 3; ++i) {
            vec3 L = lightDirs[i];
            float NdotL = max(dot(N, L), 0.0);
            if (NdotL <= 0.0) continue;
            vec3 H = normalize(V + L);
            float NdotH = max(dot(N, H), 0.0);
            float HdotV = max(dot(H, V), 0.0);
            float D = distributionGGX(NdotH, roughness);
            float G = geometrySmith(NdotV, NdotL, roughness);
            vec3 F = F0 + (1.0 - F0) * pow(1.0 - HdotV, 5.0);
            vec3 spec = (D * G * F) / max(4.0 * NdotV * NdotL, 1e-4);
            vec3 kD = (1.0 - F) * (1.0 - metallic);
            lit += (kD * albedo.rgb / 3.14159265 + spec) * (lightIntensities[i] * 2.4) * NdotL;
        }
    } else {
        float shininess = max(uShininess, 1.0);
        float hemi = N.y * 0.5 + 0.5;
        lit += mix(vec3(0.22, 0.24, 0.28), vec3(0.36, 0.38, 0.42), hemi) * albedo.rgb;
        for (int i = 0; i < 3; ++i) {
            vec3 L = lightDirs[i];
            float NdotL = max(dot(N, L), 0.0);
            if (NdotL <= 0.0) continue;
            vec3 H = normalize(V + L);
            float spec = pow(max(dot(N, H), 0.0), shininess);
            lit += (albedo.rgb * NdotL + uSpecularLinear * spec) * lightIntensities[i];
        }
    }

    lit += uEmissiveLinear;
    lit = lit / (1.0 + max(lit - 1.0, vec3(0.0)));
    fragColor = vec4(linearToSrgb(lit), albedo.a);
}
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=pathlib.Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "display.vert").write_text(VERTEX_SHADER, encoding="utf-8")
    (args.output / "display.frag").write_text(FRAGMENT_SHADER, encoding="utf-8")


if __name__ == "__main__":
    main()
