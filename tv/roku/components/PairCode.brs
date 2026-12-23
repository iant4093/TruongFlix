' One QR layout for ASCII pairing links. Version 5-L has a single block of
' 108 data bytes and 26 parity bytes. A longer link keeps the keypad flow.
function pairImage(code as string) as string
    if not createObject("roRegex","^[0-9]{6}$","").isMatch(code) then return ""
    link = m.top.host + "/#pair=" + code
    if len(link) > 106 then return ""
    bitmap = createObject("roBitmap",{width:270,height:270,alphaEnable:false})
    if bitmap = invalid then return ""
    bitmap.clear(&hffffffff)
    grid = pairGrid(pairWords(link))
    ' Six pixels per module and a four-module white border on every side.
    for y = 0 to 36
        for x = 0 to 36
            if grid[y][x] then bitmap.drawRect(24+x*6,24+y*6,6,6,&h000000ff)
        end for
    end for
    bitmap.finish()
    image = bitmap.getPng(0,0,270,270)
    path = "tmp:/pair-"+m.top.previewSlot.toStr()+".png"
    if image <> invalid and image.writeFile(path) then return path
    return ""
end function

function pairWords(link as string) as object
    ' Byte mode, 8-bit length, content, four zero bits and alternating pads.
    data = [64 + (len(link) >> 4)]
    carry = len(link) and 15
    for i = 1 to len(link)
        c = asc(mid(link,i,1))
        data.push((carry << 4) + (c >> 4))
        carry = c and 15
    end for
    data.push(carry << 4)
    pad = 236
    while data.count() < 108
        data.push(pad)
        pad = 253-pad
    end while

    ' QR Reed-Solomon generator coefficients as powers of 2 in GF(256).
    generator = [173,125,158,2,103,182,118,17,145,201,111,28,165,53,161,21,245,142,13,102,48,227,153,145,218,70]
    powers = []
    logs = createObject("roArray",256,true)
    n = 1
    for i = 0 to 254
        powers.push(n)
        logs[n] = i
        n = n << 1
        if n >= 256 then n = (n or &h11d) - (n and &h11d)
    end for
    parity = []
    for i = 0 to 26
        parity.push(0)
    end for
    for each value in data
        ' (a OR b) - (a AND b) computes bitwise XOR in BrightScript.
        factor = (value or parity[0]) - (value and parity[0])
        for i = 0 to 25
            p = 0
            if factor <> 0 then p = powers[(logs[factor]+generator[i]) mod 255]
            parity[i] = (parity[i+1] or p) - (parity[i+1] and p)
        end for
    end for
    ' The extra zero supplies the seven remainder bits after the block.
    data.append(parity)
    return data
end function

sub pairPattern(grid as object, cx as integer, cy as integer, radius as integer)
    for dy = -radius to radius
        for dx = -radius to radius
            x = cx+dx
            y = cy+dy
            if x >= 0 and x <= 36 and y >= 0 and y <= 36
                distance = abs(dx)
                if abs(dy) > distance then distance = abs(dy)
                if radius = 2 then grid[y][x] = distance <> 1 else grid[y][x] = distance <> 2 and distance <> 4
            end if
        end for
    end for
end sub

function pairGrid(data as object) as object
    grid = []
    for i = 0 to 36
        grid.push(createObject("roArray",37,true))
    end for
    for i = 0 to 36
        grid[6][i] = i mod 2 = 0
        grid[i][6] = i mod 2 = 0
    end for
    pairPattern(grid,3,3,4)
    pairPattern(grid,33,3,4)
    pairPattern(grid,3,33,4)
    pairPattern(grid,30,30,2)
    ' Format bits for L, mask 0, in both copies around the finder squares.
    coords = [0,1,2,3,4,5,7,8]
    for i = 0 to 7
        grid[coords[i]][8] = (&h77c4 and (1 << i)) <> 0
        grid[8][coords[i]] = (&h77c4 and (1 << (14-i))) <> 0
        grid[8][36-i] = (&h77c4 and (1 << i)) <> 0
        grid[36-i][8] = (&h77c4 and (1 << (14-i))) <> 0
    end for
    grid[29][8] = true
    ' Write upward then downward in two-column strips, skipping fixed modules.
    index = 0
    col = 36
    upward = true
    while col > 0
        if col = 6 then col = 5
        for row = 0 to 36
            if upward then y = 36-row else y = row
            for x = col to col-1 step -1
                if grid[y][x] = invalid
                    dark = (data[index >> 3] and (128 >> (index mod 8))) <> 0
                    grid[y][x] = dark <> ((x+y) mod 2 = 0)
                    index += 1
                end if
            end for
        end for
        upward = not upward
        col -= 2
    end while
    return grid
end function
