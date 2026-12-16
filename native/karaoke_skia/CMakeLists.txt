cmake_minimum_required(VERSION 3.24)
project(karaoke_skia_sidecar LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

# All three variables are supplied by scripts/build-karaoke-skia.py.
foreach(required KAROKE_SKIA_SOURCE KAROKE_SKIA_LIB_DIR KAROKE_SKIA_FINGERPRINT)
    if(NOT DEFINED ${required} OR "${${required}}" STREQUAL "")
        message(FATAL_ERROR "${required} is required; use scripts/build-karaoke-skia.py")
    endif()
endforeach()
if(NOT DEFINED KAROKE_PYTHON OR "${KAROKE_PYTHON}" STREQUAL "")
    find_package(Python3 REQUIRED COMPONENTS Interpreter)
    set(KAROKE_PYTHON "${Python3_EXECUTABLE}")
endif()

function(karaoke_strict_float target)
    if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU" AND NOT CMAKE_CXX_COMPILER_FRONTEND_VARIANT STREQUAL "MSVC")
        target_compile_options(${target} PRIVATE -ffp-contract=off)
    endif()
endfunction()

foreach(library skia skshaper skunicode_core skunicode_icu)
    add_library(krok_${library} STATIC IMPORTED)
    set(archive "${KAROKE_SKIA_LIB_DIR}/${CMAKE_STATIC_LIBRARY_PREFIX}${library}${CMAKE_STATIC_LIBRARY_SUFFIX}")
    if(NOT EXISTS "${archive}")
        message(FATAL_ERROR "Missing pinned Skia archive: ${archive}")
    endif()
    set_target_properties(krok_${library} PROPERTIES IMPORTED_LOCATION "${archive}")
endforeach()

add_library(karaoke_subtitle_scene STATIC
    src/effects/unit_hash.cpp
    src/effects/noise.cpp
    src/effects/geometry.cpp
    src/effects/particles.cpp
    src/effects/particles/decoration.cpp
    src/effects/particles/energy.cpp
    src/effects/particles/falling.cpp
    src/effects/particles/scanline.cpp
    src/effects/scanline_column.cpp
    src/effects/scanline_image.cpp
    src/effects/signal_state.cpp)
target_include_directories(karaoke_subtitle_scene PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/src")
karaoke_strict_float(karaoke_subtitle_scene)
find_package(Threads REQUIRED)
target_link_libraries(karaoke_subtitle_scene PUBLIC Threads::Threads)

set(ice_embed "${CMAKE_CURRENT_BINARY_DIR}/generated/flowing_ice_png.inc")
add_custom_command(OUTPUT "${ice_embed}"
    COMMAND "${KAROKE_PYTHON}" "${CMAKE_CURRENT_SOURCE_DIR}/tools/embed_material_asset.py"
            "${CMAKE_CURRENT_SOURCE_DIR}/assets/flowing_ice.png" "${ice_embed}"
    DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/assets/flowing_ice.png"
            "${CMAKE_CURRENT_SOURCE_DIR}/tools/embed_material_asset.py" VERBATIM)

add_library(karaoke_skia_core STATIC
    src/skia/core/validation_scene.cpp
    src/skia/core/motion_probe.cpp
    src/skia/core/prepared_scene.cpp
    src/skia/core/solid_outline.cpp
    src/skia/core/wipe_group.cpp
    src/skia/core/particle_ring.cpp
    src/skia/core/prepared_line.cpp
    src/skia/core/noise_transition.cpp
    src/skia/core/visual_exit.cpp
    src/skia/core/shape_signal.cpp
    src/skia/core/signal_paths.cpp
    src/skia/core/volume_signal.cpp
    src/skia/core/subtitle_gradient.cpp
    src/skia/core/scanline_feather.cpp
    src/skia/core/scanline_shape.cpp
    src/skia/core/scanline_image.cpp
    src/skia/core/static_glow.cpp
    src/skia/core/post_filter.cpp
    src/skia/core/surface_material.cpp
    src/skia/core/bitmap_guide.cpp
    src/skia/core/line_band.cpp
    src/skia/core/line_band_effects.cpp
    src/skia/core/material_texture.cpp
    src/skia/text/font_instance.cpp
    src/skia/text/shaped_cell.cpp
    src/skia/text/glyph_outline.cpp
    src/skia/text/fallback_ranges.cpp
    src/skia/text/mixed_cell.cpp
    src/skia/text/font_shaping.cpp
    src/skia/raster/raster_surface.cpp
    thirdparty/clipper2/src/clipper.engine.cpp
    "${ice_embed}")
target_include_directories(karaoke_skia_core
    PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/src" "${CMAKE_CURRENT_SOURCE_DIR}/src/skia"
           "${KAROKE_SKIA_SOURCE}" "${CMAKE_CURRENT_BINARY_DIR}/generated"
    PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/thirdparty/clipper2/include"
            "${KAROKE_SKIA_SOURCE}/third_party/externals/freetype/include")
target_compile_definitions(karaoke_skia_core PUBLIC SK_RELEASE)
target_link_libraries(karaoke_skia_core PUBLIC krok_skia krok_skshaper krok_skunicode_icu krok_skunicode_core
                                                karaoke_subtitle_scene)
karaoke_strict_float(karaoke_skia_core)
if(WIN32)
    target_link_libraries(karaoke_skia_core PUBLIC ole32 uuid)
else()
    target_link_libraries(karaoke_skia_core PUBLIC ${CMAKE_DL_LIBS})
endif()

add_executable(karaoke_skia_sidecar src/sidecar_main.cpp)
target_link_libraries(karaoke_skia_sidecar PRIVATE karaoke_skia_core)
target_compile_definitions(karaoke_skia_sidecar PRIVATE
    KAROKE_SKIA_FINGERPRINT="${KAROKE_SKIA_FINGERPRINT}")
karaoke_strict_float(karaoke_skia_sidecar)

if(WIN32)
    configure_file("${KAROKE_SKIA_LIB_DIR}/icudtl.dat" "${CMAKE_CURRENT_BINARY_DIR}/icudtl.dat" COPYONLY)
endif()
