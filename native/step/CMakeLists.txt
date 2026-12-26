# 编译独立的 STEP 转换进程。Windows 用 CMAKE_PREFIX_PATH 指向 OCCT 的 Library 目录。
cmake_minimum_required(VERSION 3.21)
project(swz-step LANGUAGES CXX)
find_path(OCCT_INC STEPCAFControl_Reader.hxx PATH_SUFFIXES opencascade REQUIRED)
find_library(OCCT_KERNEL TKernel REQUIRED)
get_filename_component(OCCT_LIB "${OCCT_KERNEL}" DIRECTORY)
add_executable(swz-step main.cpp)
target_compile_features(swz-step PRIVATE cxx_std_17)
target_include_directories(swz-step SYSTEM PRIVATE "${OCCT_INC}")
target_link_directories(swz-step PRIVATE "${OCCT_LIB}")
target_link_libraries(swz-step PRIVATE TKernel TKMath TKG3d TKG2d TKBRep TKMesh TKTopAlgo
    TKXCAF TKXSBase TKCDF TKLCAF TKRWMesh TKService TKGeomBase TKGeomAlgo)
# 7.8 起数据交换库按格式拆分。
if(EXISTS "${OCCT_LIB}/${CMAKE_SHARED_LIBRARY_PREFIX}TKDESTEP${CMAKE_IMPORT_LIBRARY_SUFFIX}" OR EXISTS "${OCCT_LIB}/libTKDESTEP.so")
    target_link_libraries(swz-step PRIVATE TKDESTEP TKDEGLTF TKDE)
else()
    target_link_libraries(swz-step PRIVATE TKXDESTEP TKSTEP TKSTEPBase TKSTEPAttr TKXDE)
endif()
if(WIN32)
    target_compile_options(swz-step PRIVATE /utf-8)
    install(TARGETS swz-step RUNTIME_DEPENDENCIES
        DIRECTORIES "${OCCT_LIB}/../bin"
        PRE_EXCLUDE_REGEXES "^(api-ms-|ext-ms-)"
        POST_EXCLUDE_REGEXES "[/\\\\][Ww][Ii][Nn][Dd][Oo][Ww][Ss][/\\\\]"
        RUNTIME DESTINATION .)
    install(DIRECTORY "${OCCT_LIB}/../share/opencascade/resources/" DESTINATION resources
        PATTERN "Shaders" EXCLUDE PATTERN "Textures" EXCLUDE)
    install(DIRECTORY "${OCCT_LIB}/../share/doc/opencascade/" DESTINATION licenses)
else()
    install(TARGETS swz-step RUNTIME DESTINATION .)
endif()
